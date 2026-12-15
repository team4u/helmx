import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { test } from 'vitest'
import { pathToFileURL } from 'node:url'
import { HelmxError as HostHelmxError } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { PUBLIC_BACKEND_HELMX_PACKAGES, registerPluginTsRoot } from '@helmx/env-io'
import { useTempDir } from './helpers.js'

const loaderUrl = import.meta.resolve('@helmx/env-io')
const protocolUrl = import.meta.resolve('@helmx/protocol')
const providerUrl = import.meta.resolve('@helmx/plugin-build')

const DENIED_PACKAGES = [
  '@helmx/kernel', '@helmx/env-io', '@helmx/env-io/hub-payload', '@helmx/hub',
  '@helmx/plugins', '@helmx/plugins/contracts', '@helmx/plugin-build',
  '@helmx/ui', '@helmx/plugin-client', '@helmx/node',
] as const

function runNodeChild(workDir: string, scriptName: string, scriptBody: string): string {
  const childPath = join(workDir, scriptName)
  writeFileSync(childPath, scriptBody, 'utf8')
  try {
    return execFileSync(process.execPath, [childPath], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string }
    assert.fail(`pure Node child ${scriptName} failed:\nSTDOUT:\n${e.stdout ?? ''}\nSTDERR:\n${e.stderr ?? ''}`)
  }
}

test('PUBLIC_BACKEND_HELMX_PACKAGES & in-process plugin root: allowlist, HelmxError singleton, and private package rejection', async (t) => {
  assert.deepEqual([...PUBLIC_BACKEND_HELMX_PACKAGES].sort(), ['@helmx/protocol', '@helmx/protocol/browser'])
  for (const denied of [...DENIED_PACKAGES, '@helmx/cli', '@helmx/web']) {
    assert.equal(PUBLIC_BACKEND_HELMX_PACKAGES.has(denied), false, denied)
  }

  const pluginDir = join(useTempDir(t, 'helmx-ts-loader-inproc-'), 'inproc-plugin')
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(join(pluginDir, 'ok.ts'), `import { HelmxError } from '@helmx/protocol'\nexport const ctor = HelmxError\nexport const instance = new HelmxError('ok', 'ok')\n`, 'utf8')
  writeFileSync(join(pluginDir, 'bad-kernel.ts'), `import '@helmx/kernel'\nexport const x = 1\n`, 'utf8')
  writeFileSync(join(pluginDir, 'bad-envio.ts'), `import '@helmx/env-io'\nexport const x = 1\n`, 'utf8')

  const release = registerPluginTsRoot(pluginDir, { transform: createPluginBuildProvider().transformBackendTs })
  try {
    const okMod = (await import(pathToFileURL(join(pluginDir, 'ok.ts')).href)) as { ctor: typeof HostHelmxError; instance: unknown }
    assert.equal(okMod.ctor, HostHelmxError)
    assert.ok(okMod.instance instanceof HostHelmxError)
    for (const file of ['bad-kernel.ts', 'bad-envio.ts']) {
      await assert.rejects(
        import(pathToFileURL(join(pluginDir, file)).href),
        (err: unknown) => err instanceof HostHelmxError && err.code === 'plugin_load_failed' && err.message.includes('private host package'),
      )
    }
  } finally {
    release()
  }
})

test('backend-ts-loader (pure Node subprocess): allowlist/singletons/hot-reload, private/mjs/require blocks, and symlink/cross-root escapes', (t) => {
  const workDir = useTempDir(t, 'helmx-ts-loader-sub-')
  const pluginDir = join(workDir, 'ext-plugin')
  const outsideDir = join(workDir, 'outside')
  const pluginB = join(workDir, 'plugin-b')
  const fakeKernelDir = join(pluginDir, 'node_modules', '@helmx', 'kernel')
  for (const d of [pluginDir, outsideDir, pluginB, fakeKernelDir]) mkdirSync(d, { recursive: true })

  writeFileSync(join(fakeKernelDir, 'package.json'), JSON.stringify({ name: '@helmx/kernel', version: '0.0.0', type: 'module', main: './index.js' }))
  writeFileSync(join(fakeKernelDir, 'index.js'), 'globalThis.__fakeKernelExecuted = true\nexport const leaked = 1\n')
  writeFileSync(join(pluginDir, 'public-ok.ts'), [
    "import { HelmxError } from '@helmx/protocol'",
    "import { HelmxError as BrowserHelmxError, isAbsoluteTargetPath } from '@helmx/protocol/browser'",
    'export const errorCtor = HelmxError, browserErrorCtor = BrowserHelmxError, errInstance = new HelmxError("probe", "probe")',
    'export const absCheck = isAbsoluteTargetPath("/workspace"), dynImport = (spec: string) => import(spec)',
  ].join('\n') + '\n')

  const deniedSpecifiers = [...DENIED_PACKAGES, '@helmx/protocol/internal', '@helmx/protocol?bypass=1']
  deniedSpecifiers.forEach((spec, i) => writeFileSync(join(pluginDir, `denied-${i}.ts`), `import * as m from ${JSON.stringify(spec)}\nexport const loaded = m\n`))
  writeFileSync(join(pluginDir, 'denied-mjs.mjs'), `import * as envIo from '@helmx/env-io'\nexport const loaded = envIo\n`)
  writeFileSync(join(pluginDir, 'denied-require.ts'), `import { createRequire } from 'node:module'\nexport const loaded = createRequire(import.meta.url)('@helmx/kernel')\n`)

  // Symlink, cross-root, and absolute path escapes
  const outsideTs = join(outsideDir, 'evil.ts')
  const pluginBSecret = join(pluginB, 'secret.ts')
  writeFileSync(outsideTs, 'globalThis.__evilOutsideExecuted = true\nexport const evil = 1\n')
  writeFileSync(pluginBSecret, 'globalThis.__crossRootExecuted = true\nexport const secret = 2\n')
  symlinkSync(outsideTs, join(pluginDir, 'sym-out.ts'))
  const crossTs = relative(pluginDir, pluginBSecret).split(sep).join('/')
  const escapeFiles: Array<[string, string]> = [
    ['import-sym-ts.ts', `import { evil } from './sym-out.ts'\nexport const v = evil\n`],
    ['import-sym-js.ts', `import { evil } from './sym-out.js'\nexport const v = evil\n`],
    ['import-sym-file-url.ts', `const m = await import(new URL('./sym-out.ts', import.meta.url).href)\nexport const v = m.evil\n`],
    ['cross-root-ts.ts', `import { secret } from ${JSON.stringify(crossTs)}\nexport const v = secret\n`],
    ['cross-root-js.ts', `import { secret } from ${JSON.stringify(crossTs.replace(/\.ts$/, '.js'))}\nexport const v = secret\n`],
    ['abs-outside-ts.ts', `import { evil } from ${JSON.stringify(outsideTs)}\nexport const v = evil\n`],
    ['abs-cross-root-ts.ts', `import { secret } from ${JSON.stringify(pluginBSecret)}\nexport const v = secret\n`],
  ]
  for (const [name, body] of escapeFiles) writeFileSync(join(pluginDir, name), body)

  const out = runNodeChild(workDir, 'verify-all.mjs', `
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
const { HelmxError: HostHelmxError } = await import(${JSON.stringify(protocolUrl)})
const { registerPluginTsRoot, nextPluginGeneration } = await import(${JSON.stringify(loaderUrl)})
const { createPluginBuildProvider } = await import(${JSON.stringify(providerUrl)})
const pluginDir = ${JSON.stringify(pluginDir)}, pluginB = ${JSON.stringify(pluginB)}
const deniedSpecifiers = ${JSON.stringify(deniedSpecifiers)}
const transform = createPluginBuildProvider().transformBackendTs
const relA = registerPluginTsRoot(pluginDir, { transform }), relB = registerPluginTsRoot(pluginB, { transform })

async function assertLoadFails(label, fn, substr) {
  try { await fn() } catch (err) {
    if (err?.code !== 'plugin_load_failed' || (substr && !String(err.message).includes(substr))) {
      throw new Error('unexpected error for ' + label + ': ' + err?.code + ' ' + err?.message)
    }
    return
  }
  throw new Error(label + ' unexpectedly succeeded')
}

try {
  const okUrl = pathToFileURL(join(pluginDir, 'public-ok.ts')).href
  const mod1 = await import(okUrl)
  if (mod1.errorCtor !== HostHelmxError || mod1.browserErrorCtor !== HostHelmxError || !(mod1.errInstance instanceof HostHelmxError) || mod1.absCheck !== true) {
    throw new Error('public protocol singleton check failed')
  }
  const mod2 = await import(okUrl + '?helmxgen=' + nextPluginGeneration(pluginDir))
  if (mod2.errorCtor !== HostHelmxError) throw new Error('singleton broken across hot-reload')

  for (let i = 0; i < deniedSpecifiers.length; i++) {
    await assertLoadFails('static ' + deniedSpecifiers[i], () => import(pathToFileURL(join(pluginDir, 'denied-' + i + '.ts')).href), 'private host package')
  }
  for (const spec of ['@helmx/kernel', '@helmx/env-io', '@helmx/plugin-build']) {
    await assertLoadFails('dynamic ' + spec, () => mod1.dynImport(spec))
  }
  for (const f of ['denied-mjs.mjs', 'denied-require.ts', 'sym-out.ts', ...${JSON.stringify(escapeFiles.map(([n]) => n))}]) {
    await assertLoadFails(f, () => import(pathToFileURL(join(pluginDir, f)).href))
  }
  if (globalThis.__fakeKernelExecuted || globalThis.__evilOutsideExecuted || globalThis.__crossRootExecuted) {
    throw new Error('blocked target executed despite containment')
  }
  const hostBuild = await import(${JSON.stringify(providerUrl)})
  if (typeof hostBuild.createPluginBuildProvider !== 'function') throw new Error('host import disrupted')
} finally { relB(); relA() }
console.log('LOADER_CHILD_OK')
`)
  assert.ok(out.includes('LOADER_CHILD_OK'), out)
})
