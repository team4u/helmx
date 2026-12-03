/**
 * Unit tests for `buildPluginStandaloneBundle` and `createPluginBuildProvider().buildPluginStandaloneBundle`:
 * - TS plugin with `clientRoot: './client'` + pure-JS ESM/CJS backend npm deps + frontend `clientDependencies`
 *   -> single-file `index.mjs` + plaintext `dist-client/` (no `.gz`) + slim `plugin.json` (no `package.json`);
 * - Backend-only plugins (`hasClient: false`) and already-prebuilt plugins (cleanly copying non-`.gz` files);
 * - Rejection of `.node` native binaries, native addon loaders, and private `@helmx/*` (`422 plugin_bundle_unsupported`);
 * - Large bundle `sizeWarning` (> 512 KiB);
 * - `verifyDir` failure -> `422 plugin_bundle_doctor_failed` leaving `outDir` untouched;
 * - Manifest/import symlink escape guards and non-bundle directory overwrite protection.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  HelmxError,
  PREBUILT_CLIENT_DIR_NAME,
  PREBUILT_CLIENT_MANIFEST_FILE,
  assertPrebuiltClientManifest,
} from '@helmx/protocol'
import {
  STANDALONE_BUNDLE_SIZE_WARNING_BYTES,
  buildPluginClientBundleDir,
  buildPluginStandaloneBundle,
  createPluginBuildProvider,
} from '../src/index.js'

let workDir: string

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'helmx-standalone-bundle-'))
}, { timeout: 60_000 })

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true })
}, { timeout: 60_000 })

function listFilesRecursive(root: string, prefix = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(join(root, entry.name), rel))
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
  return out.sort()
}

test('buildPluginStandaloneBundle: bundles TS backend + pure-JS ESM/CJS deps + plaintext dist-client and strips clientRoot/npmDependencies', { timeout: 60_000 }, async () => {
  const pluginDir = join(workDir, 'rich-plugin')
  const outDir = join(workDir, 'rich-bundle')
  mkdirSync(join(pluginDir, 'client'), { recursive: true })
  mkdirSync(join(pluginDir, 'node_modules', 'tiny-esm-dep'), { recursive: true })
  mkdirSync(join(pluginDir, 'node_modules', 'tiny-cjs-dep'), { recursive: true })
  mkdirSync(join(pluginDir, 'node_modules', 'tiny-ui-dep'), { recursive: true })

  writeFileSync(
    join(pluginDir, 'node_modules', 'tiny-esm-dep', 'package.json'),
    JSON.stringify({ name: 'tiny-esm-dep', type: 'module', main: 'index.js' }),
  )
  writeFileSync(
    join(pluginDir, 'node_modules', 'tiny-esm-dep', 'index.js'),
    'export function formatGreeting(name) { return `hello:${name}` }\n',
  )

  writeFileSync(
    join(pluginDir, 'node_modules', 'tiny-cjs-dep', 'package.json'),
    JSON.stringify({ name: 'tiny-cjs-dep', main: 'index.js' }),
  )
  writeFileSync(
    join(pluginDir, 'node_modules', 'tiny-cjs-dep', 'index.js'),
    'const path = require("node:path"); module.exports = { joinSegments: (a, b) => path.posix.join(a, b) };\n',
  )

  writeFileSync(
    join(pluginDir, 'node_modules', 'tiny-ui-dep', 'package.json'),
    JSON.stringify({ name: 'tiny-ui-dep', type: 'module', main: 'index.js' }),
  )
  writeFileSync(
    join(pluginDir, 'node_modules', 'tiny-ui-dep', 'index.js'),
    'export const uiBadgeLabel = "bundled-ui-dep-ok";\n',
  )

  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify(
      {
        id: 'rich-plugin',
        name: { en: 'Rich Plugin', 'zh-CN': '富插件' },
        description: 'Demo standalone bundle',
        version: '1.2.3',
        main: 'index.ts',
        clientRoot: './client',
        clientDependencies: ['tiny-ui-dep'],
        dependencies: ['builtin:notes'],
      },
      null,
      2,
    ),
  )
  writeFileSync(
    join(pluginDir, 'package.json'),
    JSON.stringify({
      name: 'rich-plugin',
      version: '1.2.3',
      dependencies: {
        'tiny-esm-dep': '^1.0.0',
        'tiny-cjs-dep': '^1.0.0',
        'tiny-ui-dep': '^1.0.0',
      },
    }),
  )
  writeFileSync(
    join(pluginDir, 'index.ts'),
    [
      "import { HelmxError, type PluginDefinition } from '@helmx/protocol'",
      "import { formatGreeting } from 'tiny-esm-dep'",
      "import cjsDep from 'tiny-cjs-dep'",
      'export default {',
      "  id: 'rich-plugin',",
      "  name: { en: 'Rich Plugin', 'zh-CN': '富插件' },",
      "  version: '1.2.3',",
      "  clientRoot: './client',",
      "  npmDependencies: { 'tiny-ui-dep': '/should/be/stripped' },",
      '  definePlugin(ctx) {',
      '    ctx.action({',
      "      id: 'greet',",
      "      description: 'Greet using bundled deps',",
      '      inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },',
      '      outputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"], additionalProperties: false },',
      '      idempotent: true,',
      '      handler(input: { name: string }) {',
      '        if (!input.name) throw new HelmxError("validation_error", "empty", 400)',
      '        return { message: cjsDep.joinSegments(formatGreeting(input.name), "ok") }',
      '      },',
      '    })',
      '    ctx.ui.workbenchPanel({',
      "      id: 'rich-panel',",
      "      label: 'Rich Panel',",
      "      client: { module: 'index.tsx', export: 'RichPanel' },",
      '    })',
      '  },',
      '} satisfies PluginDefinition',
    ].join('\n'),
  )
  writeFileSync(
    join(pluginDir, 'client', 'styles.css'),
    '@media (hover: hover) { .rich-card:hover { opacity: 0.9; } }\n',
  )
  writeFileSync(
    join(pluginDir, 'client', 'index.tsx'),
    [
      "import { uiBadgeLabel } from 'tiny-ui-dep'",
      "import './styles.css'",
      'export function RichPanel() { return uiBadgeLabel }',
    ].join('\n'),
  )

  const provider = createPluginBuildProvider()
  assert.equal(typeof provider.buildPluginStandaloneBundle, 'function')
  const result = await provider.buildPluginStandaloneBundle!({ pluginDir, outDir })

  assert.equal(result.pluginId, 'rich-plugin')
  assert.equal(result.outDir, outDir)
  assert.equal(result.hasClient, true)
  assert.equal(result.sizeWarning, undefined)

  const diskFiles = listFilesRecursive(outDir)
  assert.deepEqual([...result.files].sort(), diskFiles)
  assert.equal(diskFiles.some((f) => f.endsWith('.gz')), false, `standalone bundle must contain zero .gz files: ${diskFiles.join(', ')}`)
  assert.equal(existsSync(join(outDir, 'package.json')), false, 'standalone bundle must not emit package.json')
  assert.equal(existsSync(join(outDir, 'node_modules')), false, 'standalone bundle must not emit node_modules')

  const slimManifest = JSON.parse(readFileSync(join(outDir, 'plugin.json'), 'utf8')) as Record<string, unknown>
  assert.deepEqual(slimManifest, {
    id: 'rich-plugin',
    name: { en: 'Rich Plugin', 'zh-CN': '富插件' },
    description: 'Demo standalone bundle',
    version: '1.2.3',
    main: 'index.mjs',
    clientDist: './dist-client',
    dependencies: ['builtin:notes'],
  })

  const backendCode = readFileSync(join(outDir, 'index.mjs'), 'utf8')
  assert.match(backendCode, /@helmx\/protocol/, '@helmx/protocol must remain external')
  assert.match(backendCode, /hello:/, 'pure-JS ESM dep must be inlined')
  assert.match(backendCode, /joinSegments/, 'pure-JS CJS dep must be inlined')

  const clientManifest = assertPrebuiltClientManifest(
    JSON.parse(readFileSync(join(outDir, PREBUILT_CLIENT_DIR_NAME, PREBUILT_CLIENT_MANIFEST_FILE), 'utf8')),
    join(outDir, PREBUILT_CLIENT_DIR_NAME),
  )
  const panelEntry = clientManifest.modules['index.tsx']!
  assert.ok(panelEntry.exports.includes('RichPanel'))
  const clientCode = readFileSync(join(outDir, PREBUILT_CLIENT_DIR_NAME, panelEntry.entryFile), 'utf8')
  assert.match(clientCode, /bundled-ui-dep-ok/, 'frontend clientDependency must be inlined')

  // Dynamically import the bundled backend directly (bridging external `@helmx/protocol` like the host loader)
  // and confirm definition normalization & CJS require shim work.
  const protocolUrl = import.meta.resolve('@helmx/protocol')
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@helmx/protocol') return { url: protocolUrl, shortCircuit: true }
      return nextResolve(specifier, context)
    },
  })
  let imported: {
    default: {
      id: string
      clientRoot?: string
      npmDependencies?: unknown
      prebuiltClientDir?: string
      definePlugin: (ctx: unknown) => void
    }
  }
  try {
    imported = (await import(`${pathToFileURL(join(outDir, 'index.mjs')).href}?t=1`)) as typeof imported
  } finally {
    hooks.deregister()
  }
  assert.equal(imported.default.id, 'rich-plugin')
  assert.equal(imported.default.clientRoot, undefined, 'source clientRoot must be stripped')
  assert.equal(imported.default.npmDependencies, undefined, 'source npmDependencies must be stripped')
  assert.equal(imported.default.prebuiltClientDir, './dist-client')
  let capturedHandler: ((input: { name: string }) => { message: string }) | undefined
  imported.default.definePlugin({
    action: (spec: { handler: (input: { name: string }) => { message: string } }) => {
      capturedHandler = spec.handler
    },
    ui: { workbenchPanel: () => {} },
  })
  assert.ok(capturedHandler)
  assert.deepEqual(capturedHandler({ name: 'helmx' }), { message: 'hello:helmx/ok' })

  const actualTotalBytes = diskFiles.reduce((sum, rel) => sum + statSync(join(outDir, rel)).size, 0)
  assert.equal(result.totalBytes, actualTotalBytes)

  // Re-bundling over an existing standalone bundle outDir succeeds cleanly.
  const rebuilt = await buildPluginStandaloneBundle({ pluginDir, outDir })
  assert.equal(rebuilt.pluginId, 'rich-plugin')
  assert.deepEqual([...rebuilt.files].sort(), listFilesRecursive(outDir))
})

test('buildPluginStandaloneBundle: supports backend-only plugins and cleanly copies already-prebuilt plugins without .gz', { timeout: 60_000 }, async () => {
  // 1. Backend-only plugin
  const backendOnlyDir = join(workDir, 'backend-only')
  const backendOnlyOut = join(workDir, 'backend-only-out')
  mkdirSync(backendOnlyDir, { recursive: true })
  writeFileSync(join(backendOnlyDir, 'plugin.json'), JSON.stringify({ id: 'backend-only', version: '0.2.0', main: 'index.ts' }))
  writeFileSync(
    join(backendOnlyDir, 'index.ts'),
    'export default { id: "backend-only", definePlugin(ctx: any) { ctx.action({ id: "ping", description: "p", inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: () => ({}) }) } }\n',
  )

  const backendRes = await buildPluginStandaloneBundle({ pluginDir: backendOnlyDir, outDir: backendOnlyOut })
  assert.equal(backendRes.hasClient, false)
  assert.deepEqual(backendRes.files, ['index.mjs', 'plugin.json'])
  const backendManifest = JSON.parse(readFileSync(join(backendOnlyOut, 'plugin.json'), 'utf8')) as Record<string, unknown>
  assert.equal(backendManifest['clientDist'], undefined)

  // 2. Already-prebuilt source plugin (no clientRoot, only dist-client/ containing .gz files)
  const prebuiltSrcClient = join(workDir, 'tmp-src-client')
  const prebuiltPluginDir = join(workDir, 'prebuilt-plugin')
  const prebuiltBundleOut = join(workDir, 'prebuilt-bundle-out')
  mkdirSync(prebuiltSrcClient, { recursive: true })
  mkdirSync(prebuiltPluginDir, { recursive: true })
  writeFileSync(join(prebuiltSrcClient, 'index.tsx'), 'export function PrebuiltPanel() { return "prebuilt-ok" }\n')
  await buildPluginClientBundleDir({
    pluginId: 'prebuilt-plugin',
    clientRoot: prebuiltSrcClient,
    outDir: join(prebuiltPluginDir, PREBUILT_CLIENT_DIR_NAME),
    emitGzip: true,
  })
  assert.ok(readdirSync(join(prebuiltPluginDir, PREBUILT_CLIENT_DIR_NAME)).some((f) => f.endsWith('.gz')))
  writeFileSync(
    join(prebuiltPluginDir, 'plugin.json'),
    JSON.stringify({ id: 'prebuilt-plugin', main: 'index.mjs', clientDist: './dist-client' }),
  )
  writeFileSync(
    join(prebuiltPluginDir, 'index.mjs'),
    'export default { id: "prebuilt-plugin", definePlugin() {} }\n',
  )

  const copiedRes = await buildPluginStandaloneBundle({ pluginDir: prebuiltPluginDir, outDir: prebuiltBundleOut })
  assert.equal(copiedRes.hasClient, true)
  const copiedFiles = listFilesRecursive(prebuiltBundleOut)
  assert.equal(copiedFiles.some((f) => f.endsWith('.gz')), false, 'copied prebuilt client must strip .gz files by default')
  assert.ok(copiedFiles.includes('dist-client/manifest.json'))
  assert.ok(copiedFiles.some((f) => f.startsWith('dist-client/') && f.endsWith('.mjs')))

  // 3. package.json#helmx manifest (without plugin.json) + clientRoot '.' + named `export const plugin`
  const helmxPkgDir = join(workDir, 'helmx-field-plugin')
  const helmxPkgOut = join(workDir, 'helmx-field-out')
  mkdirSync(helmxPkgDir, { recursive: true })
  writeFileSync(
    join(helmxPkgDir, 'package.json'),
    JSON.stringify({
      name: 'helmx-field-plugin',
      version: '0.4.0',
      description: 'From package.json#helmx',
      helmx: { main: 'index.js', clientRoot: '.' },
    }),
  )
  writeFileSync(
    join(helmxPkgDir, 'index.ts'),
    'import { readFileSync } from "node:fs"\nexport const plugin = { id: "helmx-field-plugin", definePlugin() { void readFileSync } }\n',
  )
  writeFileSync(join(helmxPkgDir, 'client.tsx'), 'export function RootPanel() { return "root-client-ok" }\n')
  const helmxPkgRes = await buildPluginStandaloneBundle({ pluginDir: helmxPkgDir, outDir: helmxPkgOut })
  assert.equal(helmxPkgRes.pluginId, 'helmx-field-plugin')
  assert.equal(helmxPkgRes.hasClient, true)
  const helmxClientManifest = assertPrebuiltClientManifest(
    JSON.parse(readFileSync(join(helmxPkgOut, PREBUILT_CLIENT_DIR_NAME, PREBUILT_CLIENT_MANIFEST_FILE), 'utf8')),
    join(helmxPkgOut, PREBUILT_CLIENT_DIR_NAME),
  )
  assert.deepEqual(Object.keys(helmxClientManifest.modules), ['client.tsx'])
  const importedNamed = (await import(`${pathToFileURL(join(helmxPkgOut, 'index.mjs')).href}?t=named`)) as {
    default: { id: string; prebuiltClientDir?: string }
  }
  assert.equal(importedNamed.default.id, 'helmx-field-plugin')
  assert.equal(importedNamed.default.prebuiltClientDir, './dist-client')
})

test('buildPluginStandaloneBundle: rejects .node native binaries, dynamic native loaders, and private @helmx/* with 422 plugin_bundle_unsupported', { timeout: 60_000 }, async () => {
  // 1. Direct .node import
  const directNativeDir = join(workDir, 'native-direct')
  mkdirSync(directNativeDir, { recursive: true })
  writeFileSync(join(directNativeDir, 'plugin.json'), JSON.stringify({ id: 'native-direct', main: 'index.ts' }))
  writeFileSync(join(directNativeDir, 'addon.node'), 'ELF-fake-binary')
  writeFileSync(
    join(directNativeDir, 'index.ts'),
    'import addon from "./addon.node"\nexport default { id: "native-direct", definePlugin() { void addon } }\n',
  )
  const nativeOut = join(workDir, 'native-direct-out')
  await assert.rejects(
    buildPluginStandaloneBundle({ pluginDir: directNativeDir, outDir: nativeOut }),
    (err: unknown) =>
      err instanceof HelmxError &&
      err.code === 'plugin_bundle_unsupported' &&
      err.status === 422 &&
      err.message.includes('addon.node'),
  )
  assert.equal(existsSync(nativeOut), false)

  // 2. Indirect .node via third-party package main
  const pkgNativeDir = join(workDir, 'native-pkg')
  mkdirSync(join(pkgNativeDir, 'node_modules', 'fake-sqlite'), { recursive: true })
  writeFileSync(
    join(pkgNativeDir, 'node_modules', 'fake-sqlite', 'package.json'),
    JSON.stringify({ name: 'fake-sqlite', main: 'binding.node' }),
  )
  writeFileSync(join(pkgNativeDir, 'node_modules', 'fake-sqlite', 'binding.node'), 'fake-binary')
  writeFileSync(join(pkgNativeDir, 'plugin.json'), JSON.stringify({ id: 'native-pkg', main: 'index.ts' }))
  writeFileSync(
    join(pkgNativeDir, 'index.ts'),
    'import sqlite from "fake-sqlite"\nexport default { id: "native-pkg", definePlugin() { void sqlite } }\n',
  )
  await assert.rejects(
    buildPluginStandaloneBundle({ pluginDir: pkgNativeDir, outDir: join(workDir, 'native-pkg-out') }),
    (err: unknown) => err instanceof HelmxError && err.code === 'plugin_bundle_unsupported' && err.status === 422,
  )

  // 3. Dynamic native addon loader package (`bindings`)
  const bindingsDir = join(workDir, 'native-bindings')
  mkdirSync(bindingsDir, { recursive: true })
  writeFileSync(join(bindingsDir, 'plugin.json'), JSON.stringify({ id: 'native-bindings', main: 'index.ts' }))
  writeFileSync(
    join(bindingsDir, 'index.ts'),
    'import bindings from "bindings"\nexport default { id: "native-bindings", definePlugin() { void bindings } }\n',
  )
  await assert.rejects(
    buildPluginStandaloneBundle({ pluginDir: bindingsDir, outDir: join(workDir, 'native-bindings-out') }),
    (err: unknown) => err instanceof HelmxError && err.code === 'plugin_bundle_unsupported' && err.status === 422,
  )

  // 4. Private host package (`@helmx/kernel`)
  const privatePkgDir = join(workDir, 'private-helmx')
  mkdirSync(privatePkgDir, { recursive: true })
  writeFileSync(join(privatePkgDir, 'plugin.json'), JSON.stringify({ id: 'private-helmx', main: 'index.ts' }))
  writeFileSync(
    join(privatePkgDir, 'index.ts'),
    'import { KernelRuntime } from "@helmx/kernel"\nexport default { id: "private-helmx", definePlugin() { void KernelRuntime } }\n',
  )
  await assert.rejects(
    buildPluginStandaloneBundle({ pluginDir: privatePkgDir, outDir: join(workDir, 'private-helmx-out') }),
    (err: unknown) => err instanceof HelmxError && err.code === 'plugin_bundle_unsupported' && err.status === 422,
  )
})

test('buildPluginStandaloneBundle: emits sizeWarning when bundle exceeds 512 KiB', { timeout: 60_000 }, async () => {
  const bigDir = join(workDir, 'big-plugin')
  const bigOut = join(workDir, 'big-plugin-out')
  mkdirSync(bigDir, { recursive: true })
  writeFileSync(join(bigDir, 'plugin.json'), JSON.stringify({ id: 'big-plugin', main: 'index.ts' }))
  // Emit > 530 KiB of payload that esbuild retains inside the handler
  const bigPayload = 'A'.repeat(540 * 1024)
  writeFileSync(
    join(bigDir, 'index.ts'),
    `const PAYLOAD = ${JSON.stringify(bigPayload)};\nexport default { id: "big-plugin", definePlugin(ctx: any) { ctx.action({ id: "size", description: "s", inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: () => ({ len: PAYLOAD.length }) }) } }\n`,
  )

  const res = await buildPluginStandaloneBundle({ pluginDir: bigDir, outDir: bigOut })
  assert.ok(res.totalBytes > STANDALONE_BUNDLE_SIZE_WARNING_BYTES)
  assert.ok(typeof res.sizeWarning === 'string' && res.sizeWarning.includes('512 KiB'))
})

test('buildPluginStandaloneBundle: verifyDir failure throws 422 plugin_bundle_doctor_failed and preserves existing outDir atomically', { timeout: 60_000 }, async () => {
  const pluginDir = join(workDir, 'verify-pl')
  const outDir = join(workDir, 'verify-out')
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ id: 'verify-pl', version: '1.0.0', main: 'index.ts' }))
  writeFileSync(join(pluginDir, 'index.ts'), 'export default { id: "verify-pl", version: "1.0.0", definePlugin() {} }\n')

  // 1. Fresh outDir must not be created when verifyDir rejects
  await assert.rejects(
    buildPluginStandaloneBundle({
      pluginDir,
      outDir,
      verifyDir: async () => {
        throw new Error('simulated doctor failure')
      },
    }),
    (err: unknown) => err instanceof HelmxError && err.code === 'plugin_bundle_doctor_failed' && err.status === 422,
  )
  assert.equal(existsSync(outDir), false, 'failed verifyDir must not leave partial outDir')

  // 2. Build a valid v1 bundle first, then fail verifyDir on v2 — v1 must remain intact
  await buildPluginStandaloneBundle({ pluginDir, outDir })
  const v1Manifest = readFileSync(join(outDir, 'plugin.json'), 'utf8')
  writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ id: 'verify-pl', version: '2.0.0', main: 'index.ts' }))
  await assert.rejects(
    buildPluginStandaloneBundle({
      pluginDir,
      outDir,
      verifyDir: async (stagedDir) => {
        assert.ok(existsSync(join(stagedDir, 'index.mjs')), 'verifyDir receives populated staging dir')
        throw new HelmxError('plugin_bundle_doctor_failed', 'explicit doctor fail', 422)
      },
    }),
    (err: unknown) => err instanceof HelmxError && err.code === 'plugin_bundle_doctor_failed' && err.status === 422,
  )
  assert.equal(readFileSync(join(outDir, 'plugin.json'), 'utf8'), v1Manifest)
})

test('buildPluginStandaloneBundle: guards against manifest escapes, symlink escapes, and non-bundle outDir overwrite', { timeout: 60_000 }, async () => {
  const outsideFile = join(workDir, 'outside.ts')
  writeFileSync(outsideFile, 'export default { id: "esc", definePlugin() {} }\n')

  // 1. Escaping main in plugin.json
  const escPlugin = join(workDir, 'esc-plugin')
  mkdirSync(escPlugin, { recursive: true })
  writeFileSync(join(escPlugin, 'plugin.json'), JSON.stringify({ id: 'esc-plugin', main: '../outside.ts' }))
  await assert.rejects(
    buildPluginStandaloneBundle({ pluginDir: escPlugin, outDir: join(workDir, 'esc-out') }),
    (err: unknown) => err instanceof HelmxError && err.code === 'plugin_manifest_invalid',
  )

  // 2. Backend imports escaping pluginDir via '../', bare '..', absolute path, and file: URL
  writeFileSync(join(workDir, 'index.ts'), 'export default { id: "parent-escape", definePlugin() {} }\n')
  const escapeCases: Array<[string, string]> = [
    ['rel-esc-plugin', 'import x from "../outside.ts"\nexport default x\n'],
    ['dotdot-esc-plugin', 'import x from ".."\nexport default x\n'],
    ['abs-esc-plugin', `import x from ${JSON.stringify(outsideFile)}\nexport default x\n`],
    ['fileurl-esc-plugin', `import x from ${JSON.stringify(pathToFileURL(outsideFile).href)}\nexport default x\n`],
  ]
  for (const [name, source] of escapeCases) {
    const dir = join(workDir, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id: name, main: 'index.ts' }))
    writeFileSync(join(dir, 'index.ts'), source)
    await assert.rejects(
      buildPluginStandaloneBundle({ pluginDir: dir, outDir: join(workDir, `${name}-out`) }),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_manifest_invalid' && err.status === 400,
      `expected 400 plugin_manifest_invalid for escape case ${name}`,
    )
  }

  // 3. Invalid pluginId character sets are rejected at entry; invalid package.json#name falls back to valid dir name
  const idCheckDir = join(workDir, 'valid-dir-name')
  mkdirSync(idCheckDir, { recursive: true })
  writeFileSync(join(idCheckDir, 'index.ts'), 'export default { id: "valid-dir-name", definePlugin() {} }\n')

  for (const badId of ['../../evil', 'a/b', '@scope/pkg', 'a.b', '-leading-dash', 'builtin:foo', 'core:bar', 'has space', '']) {
    writeFileSync(join(idCheckDir, 'plugin.json'), JSON.stringify({ id: badId, main: 'index.ts' }))
    await assert.rejects(
      buildPluginStandaloneBundle({ pluginDir: idCheckDir, outDir: join(workDir, 'bad-id-out') }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition' && err.status === 400,
      `expected 400 invalid_plugin_definition for plugin.json id=${JSON.stringify(badId)}`,
    )
    writeFileSync(join(idCheckDir, 'plugin.json'), JSON.stringify({ id: 'valid-dir-name', main: 'index.ts' }))
    await assert.rejects(
      buildPluginStandaloneBundle({ pluginDir: idCheckDir, outDir: join(workDir, 'bad-opt-id-out'), pluginId: badId }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition' && err.status === 400,
      `expected 400 invalid_plugin_definition for options.pluginId=${JSON.stringify(badId)}`,
    )
  }

  // Scoped package.json#name is ignored as a pluginId fallback when plugin.json omits id (matches package-fs.ts:143).
  writeFileSync(join(idCheckDir, 'plugin.json'), JSON.stringify({ main: 'index.ts' }))
  writeFileSync(join(idCheckDir, 'package.json'), JSON.stringify({ name: '@scope/pkg', version: '1.0.0' }))
  const scopedFallbackRes = await buildPluginStandaloneBundle({
    pluginDir: idCheckDir,
    outDir: join(workDir, 'scoped-fallback-out'),
  })
  assert.equal(scopedFallbackRes.pluginId, 'valid-dir-name')

  // 4. Non-bundle existing outDir & outDir enclosing pluginDir
  const goodPlugin = join(workDir, 'good-plugin')
  mkdirSync(goodPlugin, { recursive: true })
  writeFileSync(join(goodPlugin, 'plugin.json'), JSON.stringify({ id: 'good-plugin', main: 'index.ts' }))
  writeFileSync(join(goodPlugin, 'index.ts'), 'export default { id: "good-plugin", definePlugin() {} }\n')

  const nonBundleDir = join(workDir, 'user-folder')
  mkdirSync(nonBundleDir, { recursive: true })
  writeFileSync(join(nonBundleDir, 'README.md'), 'keep me\n')
  const symOut = join(workDir, 'sym-out')
  symlinkSync(nonBundleDir, symOut, 'junction')

  for (const badOut of [goodPlugin, workDir, nonBundleDir, symOut]) {
    await assert.rejects(
      buildPluginStandaloneBundle({ pluginDir: goodPlugin, outDir: badOut }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_plugin_definition',
      `expected invalid_plugin_definition for outDir=${badOut}`,
    )
  }
  assert.equal(readFileSync(join(nonBundleDir, 'README.md'), 'utf8'), 'keep me\n')
})
