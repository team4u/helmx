import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, test } from 'vitest'
import { PLUGIN_CLIENT_CSS_EXPORT } from '@helmx/protocol'
import { useTempDir } from '@helmx/test-kit/node'
import { buildPluginStandaloneBundle, clearClientCompilerMemoryCache, compilePluginClientModule } from '../src/index.js'
import { DEPS_LIST_VERSION } from '../src/client-cache.js'
import { assertCompileFails, evalBundle, readJson, writeFakePkg, writeFiles, writeJson } from './helpers/plugin-fixtures.js'

let dataDir: string

beforeAll(async () => { dataDir = await mkdtemp(join(tmpdir(), 'helmx-plugin-css-')) })
afterAll(async () => { await rm(dataDir, { recursive: true, force: true }) })

function writePluginSource(root: string, files: Record<string, string>, entryImports: string[]): void {
  const importLines = entryImports.map((spec) => `import '${spec}'`).join('\n')
  writeFiles(root, { ...files, 'index.tsx': `${importLines}\nexport function Widget() { return 'w' }\n` })
}

describe('plugin-client-css compiler tests', { concurrent: true }, () => {
  test('merges CSS in dependency order, scopes per pluginId, tracks local @import hash, and preserves comments & allowed URLs', async () => {
    const orderRoot = join(dataDir, 'order-src')
    writePluginSource(orderRoot, {
      'first.css': '.first-rule { color: red }',
      'dep.ts': "import '../order-src/second.css'\nexport const marker = 'dep'",
      'second.css': '.second-rule { color: blue }',
    }, ['./first.css', './dep'])
    const orderMod = await evalBundle((await compilePluginClientModule('test:css-order', orderRoot, 'index.tsx', dataDir)).code)
    const orderCss = orderMod[PLUGIN_CLIENT_CSS_EXPORT] as string
    assert.equal(typeof orderCss, 'string')
    assert.match(orderCss, /^@layer plugin-ui \{[\s\S]*\}$/)
    assert.ok(orderCss.includes(':where([data-plugin-id="test:css-order"]) .first-rule'))
    assert.ok(orderCss.indexOf('.first-rule') >= 0 && orderCss.indexOf('.second-rule') > orderCss.indexOf('.first-rule'))
    assert.equal(typeof orderMod.Widget, 'function')

    const scopeRoot = join(dataDir, 'scope-per-plugin-src')
    writePluginSource(scopeRoot, {
      'styles.css': ':root { --accent: #09f; }\n@keyframes pulse { from { opacity: 0.4; } to { opacity: 1; } }\n.pill { animation: pulse 1s linear infinite; }\n@media (hover: hover) { .pill:hover { opacity: 0.8; } }',
    }, ['./styles.css'])
    const alpha = await compilePluginClientModule('ext:alpha', scopeRoot, 'index.tsx', dataDir)
    const beta = await compilePluginClientModule('ext:beta', scopeRoot, 'index.tsx', dataDir)
    assert.notEqual(alpha.contentHash, beta.contentHash)
    const alphaCss = (await evalBundle(alpha.code))[PLUGIN_CLIENT_CSS_EXPORT] as string
    const betaCss = (await evalBundle(beta.code))[PLUGIN_CLIENT_CSS_EXPORT] as string
    assert.match(alphaCss, /^@layer plugin-ui \{[\s\S]*\}$/)
    assert.match(betaCss, /^@layer plugin-ui \{[\s\S]*\}$/)
    assert.ok(alphaCss.includes(':where([data-plugin-id="ext:alpha"]) {') && alphaCss.includes(':where([data-plugin-id="ext:alpha"]) .pill'))
    assert.ok(betaCss.includes(':where([data-plugin-id="ext:beta"]) .pill') && !alphaCss.includes('ext:beta'))
    const alphaKf = alphaCss.match(/@keyframes\s+([a-zA-Z0-9_-]+)/)?.[1]
    const betaKf = betaCss.match(/@keyframes\s+([a-zA-Z0-9_-]+)/)?.[1]
    assert.ok(alphaKf?.endsWith('-pulse') && alphaKf !== 'pulse' && betaKf?.endsWith('-pulse') && alphaKf !== betaKf)
    assert.ok(alphaCss.includes(`animation: ${alphaKf} 1s linear infinite`))
    assert.match(alphaCss, /@media \(hover: hover\)\s*\{[\s\S]*?:where\(\[data-plugin-id="ext:alpha"\]\) \.pill:hover/)

    const hashRoot = join(dataDir, 'import-hash-src')
    writePluginSource(hashRoot, { 'base.css': '.base { color: red }', 'main.css': '@import "./base.css";\n.main { color: blue }' }, ['./main.css'])
    const before = await compilePluginClientModule('test:css-import-hash', hashRoot, 'index.tsx', dataDir)
    assert.match((await evalBundle(before.code))[PLUGIN_CLIENT_CSS_EXPORT] as string, /\.base/)
    await writeFile(join(hashRoot, 'base.css'), '.base { color: green }')
    const after = await compilePluginClientModule('test:css-import-hash', hashRoot, 'index.tsx', dataDir)
    assert.notEqual(before.contentHash, after.contentHash)
    assert.match((await evalBundle(after.code))[PLUGIN_CLIENT_CSS_EXPORT] as string, /green/)

    const commentRoot = join(dataDir, 'comment-src')
    writePluginSource(commentRoot, { 'styles.css': '/* 旧实现用正则扫 @import 与 url(./local.png) 会误杀本注释 */\n/* @import "./other.css"; */\n.commented { color: red }' }, ['./styles.css'])
    assert.match((await evalBundle((await compilePluginClientModule('test:css-comment', commentRoot, 'index.tsx', dataDir)).code))[PLUGIN_CLIENT_CSS_EXPORT] as string, /\.commented/)

    const urlRoot = join(dataDir, 'asset-url-src')
    writePluginSource(urlRoot, { 'styles.css': '.a { background: url(data:image/svg+xml;base64,AAA) }\n.b { background: url(https://example.com/i.png) }\n.c { background: url(//cdn.example.com/i.png) }' }, ['./styles.css'])
    const urlCss = (await evalBundle((await compilePluginClientModule('test:css-asset-url', urlRoot, 'index.tsx', dataDir)).code))[PLUGIN_CLIENT_CSS_EXPORT] as string
    for (const pat of [/url\(data:image\/svg\+xml;base64,AAA\)/, /url\(https:\/\/example\.com\/i\.png\)/, /url\(\/\/cdn\.example\.com\/i\.png\)/]) assert.match(urlCss, pat)
  })

  test('rejects local/root-relative/fragment URLs, nested remote @import, symlink escape, and ../ @import', async (t) => {
    await Promise.all(
      ([
        ['relative', '.x { background: url(./icon.png) }'],
        ['root-relative', '.x { background: url(/assets/icon.png) }'],
        ['fragment', '.x { fill: url(#grad) }'],
      ] as const).map(async ([label, decl]) => {
        const root = join(dataDir, `asset-bad-${label}-src`)
        writePluginSource(root, { 'styles.css': decl }, ['./styles.css'])
        const err = await assertCompileFails(`test:css-bad-${label}`, root, 'index.tsx', dataDir, /asset reference/, undefined, label)
        assert.match(err.message, /rejected/)
        assert.match(err.message, /data:/)
      }),
    )

    const inlineRoot = join(dataDir, 'inline-import-src')
    const nested = `data:text/css,${encodeURIComponent('@import "https://example.com/remote.css"; .nested { color: red }')}`
    writePluginSource(inlineRoot, { 'styles.css': `@import "${nested}";\n.local { color: blue }` }, ['./styles.css'])
    await assertCompileFails('test:css-inline-import', inlineRoot, 'index.tsx', dataDir, /remote @import/)

    const outsideDir = useTempDir(t, 'helmx-plugin-css-outside-')
    await writeFile(join(outsideDir, 'evil.css'), '.evil { color: red }')
    const symRoot = join(dataDir, 'symlink-src')
    writePluginSource(symRoot, {}, [])
    await symlink(join(outsideDir, 'evil.css'), join(symRoot, 'linked.css'))
    await writeFile(join(symRoot, 'index.tsx'), "import './linked.css'\nexport function Widget() { return 'w' }\n")
    await assertCompileFails('test:css-symlink', symRoot, 'index.tsx', dataDir, /out of bounds/)

    const escRoot = join(dataDir, 'import-escape-src', 'inner')
    await mkdir(escRoot, { recursive: true })
    await writeFile(join(dataDir, 'import-escape-src', 'outside.css'), '.outside { color: red }')
    writePluginSource(escRoot, { 'main.css': '@import "../outside.css";\n.main { color: blue }' }, ['./main.css'])
    await assertCompileFails('test:css-import-escape', escRoot, 'index.tsx', dataDir, /out of bounds/)
  })

  test('reserved export semantics (omitted without CSS, conflict rejected with metadata, shadowed local var safe) and v5 cache invalidation', async () => {
    const noCssRoot = join(dataDir, 'no-css-src')
    writePluginSource(noCssRoot, { 'dep.ts': 'export const v = 1' }, ['./dep'])
    const noCssMod = await evalBundle((await compilePluginClientModule('test:css-none', noCssRoot, 'index.tsx', dataDir)).code)
    assert.equal(noCssMod[PLUGIN_CLIENT_CSS_EXPORT], undefined)
    assert.equal(typeof noCssMod.Widget, 'function')

    const conflictRoot = join(dataDir, 'conflict-src')
    writeFiles(conflictRoot, { 'styles.css': '.c { color: red }', 'index.tsx': "import './styles.css'\nexport const __helmxClientCss = 'mine'\nexport function Widget() { return 'w' }\n" })
    const cErr = await assertCompileFails('test:css-conflict', conflictRoot, 'index.tsx', dataDir, /reserved compiler export name/)
    assert.ok(cErr.message.includes(PLUGIN_CLIENT_CSS_EXPORT))

    await Promise.all(
      [false, true].map(async (withCss) => {
        const root = join(dataDir, `metadata-conflict-${withCss}`)
        writeFiles(root, {
          'styles.css': '.reserved { color: red }',
          'index.tsx': `${withCss ? "import './styles.css'\n" : ''}const value = 'not-managed-css'\nexport { value as ${PLUGIN_CLIENT_CSS_EXPORT} }\n/*! 保留的尾部许可证注释 */\n`,
        })
        await assertCompileFails(`test:css-reserved-${withCss}`, root, 'index.tsx', dataDir, new RegExp(PLUGIN_CLIENT_CSS_EXPORT))
      }),
    )

    const shadowRoot = join(dataDir, 'shadow-src')
    writeFiles(shadowRoot, {
      'styles.css': '.shadow { color: red }',
      'index.tsx': "import './styles.css'\nconst __helmxClientCss = 'plugin-local-value'\nexport function Widget() { return typeof __helmxClientCss + ':' + __helmxClientCss }\nexport const __helmxCssText = 'also-local'\nexport function ShadowWidget() { return __helmxCssText }\n",
    })
    const shadowMod = await evalBundle((await compilePluginClientModule('test:css-shadow', shadowRoot, 'index.tsx', dataDir)).code)
    assert.equal((shadowMod.Widget as () => string)(), 'string:plugin-local-value')
    assert.equal(shadowMod.__helmxCssText, 'also-local')
    assert.equal((shadowMod.ShadowWidget as () => string)(), 'also-local')
    const shadowCss = shadowMod[PLUGIN_CLIENT_CSS_EXPORT] as string
    assert.ok(shadowCss.includes('.shadow') && !shadowCss.includes('plugin-local-value'))

    const verRoot = join(dataDir, 'cache-version-src')
    writePluginSource(verRoot, { 'styles.css': '.v3 { color: red }' }, ['./styles.css'])
    const fresh = await compilePluginClientModule('test:css-cache-version', verRoot, 'index.tsx', dataDir)
    const suffix = createHash('sha1').update('test:css-cache-version').digest('hex').slice(0, 6)
    const stagingDir = join(dataDir, 'plugin-staging', `test_css-cache-version-${suffix}`)
    const depsFile = readdirSync(stagingDir).find((f) => f.endsWith('.deps.json'))!
    const listPath = join(stagingDir, depsFile)
    const list = readJson<{ version: number; contentHash: string }>(listPath)
    assert.equal(list.version, DEPS_LIST_VERSION)
    writeJson(listPath, { ...list, version: 5 })
    const artifactDir = join(stagingDir, depsFile.slice(0, -'.deps.json'.length))
    await writeFile(join(artifactDir, readdirSync(artifactDir).find((f) => f.endsWith('.mjs'))!), 'export const POISON = 1\n')

    const after = await compilePluginClientModule('test:css-cache-version', verRoot, 'index.tsx', dataDir)
    assert.equal(after.contentHash, fresh.contentHash)
    assert.equal(after.code, fresh.code)
    assert.match((await evalBundle(after.code))[PLUGIN_CLIENT_CSS_EXPORT] as string, /\.v3/)
  })

  test('authorized npmRoots CSS imports are resolved, scoped, cache-invalidated, and bundled; undeclared/escape/non-CSS paths stay rejected', async (t) => {
    const workDir = await realpath(useTempDir(t, 'helmx-npm-css-'))
    const cacheDir = join(workDir, 'cache')
    const outsideDir = join(workDir, 'outside')
    writeFiles(outsideDir, { 'secret.css': '.secret { color: red }\n' })

    const pluginDir = join(workDir, 'plugin')
    const clientRoot = join(pluginDir, 'client')
    const nmDir = join(pluginDir, 'node_modules')

    writeFakePkg(nmDir, '@scope/css-pkg', {
      'index.js': 'export const ok = true\n',
      'lib/internal.js': 'export const internal = "hidden"\n',
      'css/parts/base.css': '.npm-base { color: rgb(1, 2, 3); }\n',
      'css/theme.css': '@import "./parts/base.css";\n@keyframes spin { from { opacity: 0.2; } to { opacity: 1; } }\n.npm-term { animation: spin 1s linear infinite; mask-image: url("data:image/svg+xml;utf8,<svg/>"); }\n',
      'css/bad-asset.css': '.bad-asset { background: url(./icon.png); }\n',
      'css/bad-import.css': '@import "../../../../../outside/secret.css";\n.bad-import { color: red; }\n',
    })
    writeFakePkg(
      nmDir,
      'exp-css-pkg',
      {
        'index.js': 'export const expOk = true\n',
        'dist/style.css': '.exp-style { color: rgb(4, 5, 6); }\n',
        'secret.css': '.exp-secret { color: red; }\n',
      },
      { exports: { '.': './index.js', './style.css': { style: './dist/style.css' } } },
    )
    writeFakePkg(nmDir, 'undeclared-pkg', {
      'index.js': 'export const nope = true\n',
      'style.css': '.undeclared { color: red; }\n',
    })
    await symlink(join(outsideDir, 'secret.css'), join(nmDir, '@scope', 'css-pkg', 'css', 'escape.css'))
    await symlink(join(nmDir, '@scope', 'css-pkg', 'lib', 'internal.js'), join(nmDir, '@scope', 'css-pkg', 'css', 'fake.css'))

    const npmRoots = [{ packageRoot: pluginDir, specifiers: ['@scope/css-pkg', 'exp-css-pkg'] }]

    // 1. JS import + CSS @import + exports["./style.css"].style condition all bundle & scope into @layer plugin-ui.
    writePluginSource(clientRoot, {
      'local.css': '@import "exp-css-pkg/style.css";\n.local-override { color: rgb(7, 8, 9); }\n',
    }, ['@scope/css-pkg/css/theme.css', './local.css'])
    const first = await compilePluginClientModule('test:npm-css', clientRoot, 'index.tsx', cacheDir, { npmRoots })
    const firstCss = (await evalBundle(first.code))[PLUGIN_CLIENT_CSS_EXPORT] as string
    assert.match(firstCss, /^@layer plugin-ui \{[\s\S]*\}$/)
    assert.ok(firstCss.includes(':where([data-plugin-id="test:npm-css"]) .npm-base'))
    assert.ok(firstCss.includes(':where([data-plugin-id="test:npm-css"]) .npm-term'))
    assert.ok(firstCss.includes(':where([data-plugin-id="test:npm-css"]) .exp-style'))
    assert.ok(firstCss.indexOf('.npm-term') < firstCss.indexOf('.local-override'))
    assert.match(firstCss, /url\(data:image\/svg\+xml;utf8,<svg\/>\)/)
    const kf = firstCss.match(/@keyframes\s+([a-zA-Z0-9_-]+)/)?.[1]
    assert.ok(kf && kf !== 'spin' && kf.endsWith('-spin') && firstCss.includes(`animation: ${kf} 1s linear infinite`))

    // 2. Editing the npm CSS (both direct and nested @import) invalidates memory and disk caches.
    await writeFile(join(nmDir, '@scope', 'css-pkg', 'css', 'parts', 'base.css'), '.npm-base { color: rgb(11, 22, 33); }\n')
    const afterNested = await compilePluginClientModule('test:npm-css', clientRoot, 'index.tsx', cacheDir, { npmRoots })
    assert.notEqual(afterNested.contentHash, first.contentHash)
    assert.ok(((await evalBundle(afterNested.code))[PLUGIN_CLIENT_CSS_EXPORT] as string).includes('rgb(11, 22, 33)'))

    clearClientCompilerMemoryCache()
    await writeFile(join(nmDir, 'exp-css-pkg', 'dist', 'style.css'), '.exp-style { color: rgb(44, 55, 66); }\n')
    const afterDisk = await compilePluginClientModule('test:npm-css', clientRoot, 'index.tsx', cacheDir, { npmRoots })
    assert.notEqual(afterDisk.contentHash, afterNested.contentHash)
    assert.ok(((await evalBundle(afterDisk.code))[PLUGIN_CLIENT_CSS_EXPORT] as string).includes('rgb(44, 55, 66)'))

    // 3. Standalone bundle also resolves and scopes declared clientDependencies CSS subpaths.
    const standalonePluginDir = join(workDir, 'standalone-npm-css')
    writeJson(join(standalonePluginDir, 'plugin.json'), {
      id: 'standalone-npm-css',
      version: '1.0.0',
      sdk: { min: 1, max: 1 }, main: 'index.mjs',
      clientRoot: './client',
      clientDependencies: ['@scope/css-pkg'],
    })
    writeFiles(standalonePluginDir, {
      'index.mjs': 'export default { id: "standalone-npm-css", definePlugin(ctx) { ctx.ui.screen({ id: "main", client: { module: "index.tsx", export: "Widget" } }) } }\n',
      'client/index.tsx': 'import "@scope/css-pkg/css/theme.css"\nexport function Widget() { return "ok" }\n',
    })
    writeFakePkg(join(standalonePluginDir, 'node_modules'), '@scope/css-pkg', {
      'index.js': 'export const ok = true\n',
      'css/parts/base.css': '.standalone-base { color: red; }\n',
      'css/theme.css': '@import "./parts/base.css";\n.standalone-term { color: blue; }\n',
    })
    const standaloneOut = join(workDir, 'standalone-out')
    const standaloneRes = await buildPluginStandaloneBundle({ pluginDir: standalonePluginDir, outDir: standaloneOut })
    const standaloneManifest = readJson<{ modules: Record<string, { entryFile: string }> }>(join(standaloneOut, 'dist-client', 'manifest.json'))
    const standaloneJs = await readFile(join(standaloneOut, 'dist-client', standaloneManifest.modules['index.tsx']!.entryFile), 'utf8')
    assert.equal(standaloneRes.hasClient, true)
    assert.ok(standaloneJs.includes(':where([data-plugin-id=\\"standalone-npm-css\\"]) .standalone-base'))
    assert.ok(standaloneJs.includes(':where([data-plugin-id=\\"standalone-npm-css\\"]) .standalone-term'))

    // 4. Negative security cases stay strictly rejected.
    const badCases: ReadonlyArray<[string, string, RegExp, typeof npmRoots]> = [
      ['empty-roots', "import '@scope/css-pkg/css/theme.css'\nexport const v = 1\n", /reject bare dependency/, []],
      ['undeclared-pkg-css', "import 'undeclared-pkg/style.css'\nexport const v = 1\n", /reject bare dependency/, npmRoots],
      ['unexported-css', "import 'exp-css-pkg/secret.css'\nexport const v = 1\n", /reject bare dependency/, npmRoots],
      ['non-css-subpath', "import '@scope/css-pkg/lib/internal.js'\nexport const v = 1\n", /reject bare dependency/, npmRoots],
      ['traversal-css', "import '@scope/css-pkg/../undeclared-pkg/style.css'\nexport const v = 1\n", /reject bare dependency/, npmRoots],
      ['dot-segment-css', "import '@scope/css-pkg/./css/theme.css'\nexport const v = 1\n", /reject bare dependency/, npmRoots],
      ['nested-nm-css', "import '@scope/css-pkg/node_modules/evil/evil.css'\nexport const v = 1\n", /reject bare dependency/, npmRoots],
      ['symlink-escape-css', "import '@scope/css-pkg/css/escape.css'\nexport const v = 1\n", /reject bare dependency/, npmRoots],
      ['symlink-to-js', "import '@scope/css-pkg/css/fake.css'\nexport const v = 1\n", /reject bare dependency/, npmRoots],
      ['npm-local-asset-url', "import '@scope/css-pkg/css/bad-asset.css'\nexport const v = 1\n", /asset reference/, npmRoots],
      ['npm-import-escape', "import '@scope/css-pkg/css/bad-import.css'\nexport const v = 1\n", /out of bounds/, npmRoots],
    ]
    await Promise.all(
      badCases.map(async ([name, code, pat, roots]) => {
        const badRoot = join(workDir, `bad-${name}`)
        writeFiles(badRoot, { 'index.tsx': code })
        await assertCompileFails(`test:npm-css-bad-${name}`, badRoot, 'index.tsx', cacheDir, pat, roots, name)
      }),
    )
  })
})
