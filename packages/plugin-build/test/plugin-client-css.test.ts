import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, test } from 'vitest'
import { PLUGIN_CLIENT_CSS_EXPORT } from '@helmx/protocol'
import { useTempDir } from '@helmx/test-kit/node'
import { compilePluginClientModule } from '../src/index.js'
import { DEPS_LIST_VERSION } from '../src/client-cache.js'
import { assertCompileFails, evalBundle, readJson, writeFiles, writeJson } from './helpers/plugin-fixtures.js'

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
})
