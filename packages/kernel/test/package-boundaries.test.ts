import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import ts from 'typescript'

const packagesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

interface PackageManifest {
  name: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  exports?: string | Record<string, unknown>
}

function workspacePackages() {
  return readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(packagesDir, entry.name, 'package.json')))
    .map((entry) => {
      const root = join(packagesDir, entry.name)
      const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as PackageManifest
      return { root, manifest }
    })
}

function sourceFiles(root: string): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'plugin-staging') return []
    const path = join(root, entry.name)
    return entry.isDirectory() ? sourceFiles(path) : /\.(ts|tsx|mts|mjs)$/.test(entry.name) ? [path] : []
  })
}

const textCache = new Map<string, string>()
const astCache = new Map<string, ts.SourceFile>()
const importsCache = new Map<string, Array<{ specifier: string; typeOnly: boolean }>>()

function readCachedText(file: string): string {
  let text = textCache.get(file)
  if (text === undefined) {
    text = readFileSync(file, 'utf8')
    textCache.set(file, text)
  }
  return text
}

function parseNoParentAst(file: string): ts.SourceFile {
  let ast = astCache.get(file)
  if (ast === undefined) {
    ast = ts.createSourceFile(file, readCachedText(file), ts.ScriptTarget.Latest, false)
    astCache.set(file, ast)
  }
  return ast
}

function lineNumberAt(text: string, pos: number): number {
  let line = 1
  let idx = -1
  while ((idx = text.indexOf('\n', idx + 1)) !== -1 && idx < pos) {
    line += 1
  }
  return line
}

function imports(file: string, needTypeOnly = false): Array<{ specifier: string; typeOnly: boolean }> {
  if (!needTypeOnly) {
    const cached = importsCache.get(file)
    if (cached !== undefined) return cached
  }
  const text = readCachedText(file)
  if (!/\b(?:import|export|require)\b/.test(text)) {
    const empty: Array<{ specifier: string; typeOnly: boolean }> = []
    importsCache.set(file, empty)
    return empty
  }
  if (!needTypeOnly && !/\bdeclare\s+module\b/.test(text)) {
    const pre = ts.preProcessFile(text, true, true)
    const result = pre.importedFiles.map((entry) => ({ specifier: entry.fileName, typeOnly: false }))
    importsCache.set(file, result)
    return result
  }
  const source = parseNoParentAst(file)
  const result: Array<{ specifier: string; typeOnly: boolean }> = []
  const add = (node: ts.Node | undefined, typeOnly = false) => {
    if (node && ts.isStringLiteralLike(node)) result.push({ specifier: node.text, typeOnly })
  }
  if (!/\b(?:import\s*\(|require\s*\()/.test(text)) {
    for (const st of source.statements) {
      if (ts.isImportDeclaration(st)) add(st.moduleSpecifier, Boolean(st.importClause?.isTypeOnly))
      else if (ts.isExportDeclaration(st)) add(st.moduleSpecifier, Boolean(st.isTypeOnly))
    }
  } else {
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, Boolean(node.importClause?.isTypeOnly))
      if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, Boolean(node.isTypeOnly))
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal, true)
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) add(node.arguments[0], false)
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  if (!needTypeOnly) importsCache.set(file, result)
  return result
}

const forbidden: Record<string, readonly string[]> = {
  '@helmx/protocol': ['@helmx/kernel', '@helmx/hub', '@helmx/plugins', '@helmx/web', '@helmx/node', '@helmx/ui', '@helmx/plugin-client', '@helmx/plugin-build', '@helmx/env-io', '@helmx/envfabric', '@helmx/platform'],
  '@helmx/env-io': ['@helmx/kernel', '@helmx/hub', '@helmx/plugins', '@helmx/web', '@helmx/node', '@helmx/ui', '@helmx/plugin-client', '@helmx/plugin-build', '@helmx/envfabric', '@helmx/platform'],
  '@helmx/envfabric': ['@helmx/kernel', '@helmx/hub', '@helmx/hub-http', '@helmx/plugins', '@helmx/web', '@helmx/node', '@helmx/ui', '@helmx/plugin-client', '@helmx/plugin-build', '@helmx/cli', '@helmx/payload', '@helmx/platform'],
  '@helmx/platform': ['@helmx/kernel', '@helmx/hub', '@helmx/hub-http', '@helmx/plugins', '@helmx/web', '@helmx/node', '@helmx/ui', '@helmx/plugin-client', '@helmx/plugin-build', '@helmx/envfabric'],
  '@helmx/kernel': ['@helmx/plugins', '@helmx/hub', '@helmx/hub-http', '@helmx/web', '@helmx/ui', '@helmx/plugin-client', '@helmx/plugin-build', '@helmx/platform'],
  '@helmx/hub-http': ['@helmx/plugins', '@helmx/hub', '@helmx/web', '@helmx/ui', '@helmx/plugin-client', '@helmx/platform', '@helmx/node', '@helmx/plugin-build', '@helmx/cli'],
  '@helmx/plugins': ['@helmx/kernel', '@helmx/hub', '@helmx/web', '@helmx/envfabric'],
  '@helmx/plugin-build': ['@helmx/kernel', '@helmx/hub', '@helmx/web', '@helmx/plugins', '@helmx/ui', '@helmx/plugin-client', '@helmx/node', '@helmx/envfabric'],
  '@helmx/ui': ['@helmx/kernel', '@helmx/hub', '@helmx/web', '@helmx/plugins', '@helmx/plugin-client', '@helmx/node', '@helmx/plugin-build', '@helmx/cli', '@helmx/env-io', '@helmx/envfabric'],
  '@helmx/plugin-client': ['@helmx/kernel', '@helmx/hub', '@helmx/web', '@helmx/plugins', '@helmx/node', '@helmx/plugin-build', '@helmx/envfabric'],
  '@helmx/node': ['@helmx/kernel', '@helmx/hub', '@helmx/plugins', '@helmx/web', '@helmx/ui', '@helmx/plugin-client', '@helmx/plugin-build', '@helmx/envfabric'],
  '@helmx/web': ['@helmx/kernel', '@helmx/hub', '@helmx/plugins', '@helmx/node', '@helmx/plugin-build', '@helmx/envfabric'],
  '@helmx/cli': ['@helmx/kernel', '@helmx/hub', '@helmx/plugins', '@helmx/web', '@helmx/node', '@helmx/ui', '@helmx/plugin-client', '@helmx/plugin-build', '@helmx/envfabric'],
  '@helmx/test-kit': ['@helmx/kernel', '@helmx/hub', '@helmx/plugins', '@helmx/web', '@helmx/node', '@helmx/ui', '@helmx/plugin-client', '@helmx/plugin-build', '@helmx/cli', '@helmx/env-io', '@helmx/envfabric'],
}

function packageName(specifier: string): string {
  return specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]!
}

function hasPublicExport(manifest: PackageManifest, specifier: string): boolean {
  const subpath = specifier === manifest.name ? '.' : `.${specifier.slice(manifest.name.length)}`
  const exports = manifest.exports
  if (exports === undefined || typeof exports === 'string') return subpath === '.'
  const keys = Object.keys(exports)
  if (keys.length === 0) return false
  if (!keys.some((key) => key.startsWith('.'))) return subpath === '.'
  return Object.entries(exports).some(([key, value]) => {
    if (value === null) return false
    const star = key.indexOf('*')
    return star === -1 ? key === subpath : subpath.startsWith(key.slice(0, star)) && subpath.endsWith(key.slice(star + 1))
  })
}

test('production packages maintain one-way dependencies and cross boundaries only via declared public exports', { timeout: 60_000 }, () => {
  const packages = workspacePackages()
  const names = new Set(packages.map(({ manifest }) => manifest.name))
  for (const name of ['@helmx/kernel', '@helmx/platform', '@helmx/plugins', '@helmx/hub', '@helmx/hub-http', '@helmx/ui', '@helmx/plugin-client', '@helmx/plugin-build', '@helmx/env-io', '@helmx/envfabric']) {
    assert.ok(names.has(name), `missing standalone package ${name}`)
  }
  const violations: string[] = []
  for (const { root, manifest } of packages) {
    const dependencies = { ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies }
    if (manifest.name !== '@helmx/test-kit' && '@helmx/test-kit' in dependencies) {
      violations.push(`${manifest.name}: production dependencies must not include test-kit package @helmx/test-kit`)
    }
    if (manifest.name === '@helmx/plugins' && '@helmx/plugin-client' in dependencies) {
      violations.push('@helmx/plugins: browser SDK @helmx/plugin-client must stay in devDependencies, not production dependencies')
    }
    if (manifest.name === '@helmx/plugins' && '@helmx/ui' in dependencies) {
      violations.push('@helmx/plugins: browser UI package @helmx/ui must stay in devDependencies, not production dependencies')
    }
    for (const name of forbidden[manifest.name] ?? []) {
      if (name in dependencies) violations.push(`${manifest.name}: forbidden dependency ${name}`)
    }
    for (const file of sourceFiles(join(root, 'src'))) {
      const isPluginsBrowserClient =
        manifest.name === '@helmx/plugins' &&
        /\/src\/[^/]+\/client\//.test(file.replaceAll(sep, '/'))
      for (const { specifier, typeOnly } of imports(file, manifest.name === '@helmx/test-kit')) {
        const label = `${relative(packagesDir, file)}: ${specifier}`
        if (isAbsolute(specifier) || specifier.startsWith('file:')) {
          violations.push(`${label} absolute path bypasses package entry`)
          continue
        }
        if (specifier.startsWith('.')) {
          const target = relative(root, resolve(dirname(file), specifier))
          if (isAbsolute(target) || target === '..' || target.startsWith(`..${sep}`)) violations.push(`${label} relative path crosses package boundary`)
          continue
        }
        const target = packageName(specifier)
        if (!target.startsWith('@helmx/')) continue
        if (target === '@helmx/test-kit' && manifest.name !== '@helmx/test-kit') violations.push(`${label} production source must not import test-kit package @helmx/test-kit`)
        if ((forbidden[manifest.name] ?? []).includes(target)) violations.push(`${label} reverse dependency`)
        if (manifest.name === '@helmx/test-kit') {
          if (!typeOnly) violations.push(`${label} @helmx/test-kit only allows import type for cross-package references`)
        } else if (isPluginsBrowserClient && (target === '@helmx/plugin-client' || target === '@helmx/ui')) {
          if (!(target in (manifest.devDependencies ?? {}))) {
            violations.push(`${label} undeclared devDependency ${target}`)
          }
        } else if (target !== manifest.name && !(target in dependencies)) {
          violations.push(`${label} undeclared production dependency`)
        }
        if (/^@helmx\/[^/]+\/testing$/.test(specifier)) {
          violations.push(`${label} production source must not import test-only subpath ${specifier}`)
        }
        if (/\/src(?:\/|$)/.test(specifier)) violations.push(`${label} imports private source code`)
        const targetManifest = packages.find(({ manifest: candidate }) => candidate.name === target)?.manifest
        if (targetManifest && !hasPublicExport(targetManifest, specifier)) violations.push(`${label} not imported via public exports`)
      }
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'))
})

test('kernel contains no builtin-plugin sources and no plugin-only dependencies', { timeout: 60_000 }, () => {
  const kernel = workspacePackages().find(({ manifest }) => manifest.name === '@helmx/kernel')!
  assert.ok(!existsSync(join(kernel.root, 'src/builtin-plugins')), 'builtin plugins must belong to a separate package')
  for (const dependency of ['mermaid', 'cron-parser', 'esbuild', 'react', 'react-dom', 'lucide-react']) {
    assert.ok(!(dependency in (kernel.manifest.dependencies ?? {})), `kernel must not depend on ${dependency}`)
  }
})

/** Code only: strip comments and string literals so neither creates a dependency signal. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``')
}

test('companion skill kit policy lives only in @helmx/plugins (builtin:skill-kits); the kernel exposes just the ctx.host.kitSync port', { timeout: 60_000 }, () => {
  const packages = workspacePackages()
  const kernel = packages.find(({ manifest }) => manifest.name === '@helmx/kernel')!
  const plugins = packages.find(({ manifest }) => manifest.name === '@helmx/plugins')!
  // The engine (manifest rules, reconciliation, kits-state.json format, export sanitization) and the SOP skill
  // left the kernel: only the narrow `ctx.host.kitSync` coordinate port remains in the host backend adapter.
  assert.ok(!existsSync(join(kernel.root, 'src/services/kit-sync-service.ts')), 'KitSyncService must not live in the kernel')
  assert.ok(!existsSync(join(kernel.root, 'src/runtime/core-skills/skill-kits.ts')), 'the skill-kits SOP is a plugin managed skill, not a core skill')
  for (const file of sourceFiles(join(kernel.root, 'src'))) {
    const code = stripComments(readFileSync(file, 'utf8'))
    for (const token of ['KitSyncService', 'KitSyncEngine', 'kit_manifest_invalid', 'kit_export_secret', 'SKILL_KITS_SKILL_MD']) {
      assert.ok(!code.includes(token), `${relative(packagesDir, file)} must not carry companion kit policy (${token})`)
    }
    if (!file.endsWith('runtime-host-backend.ts')) {
      assert.ok(!code.includes('kits-state.json'), `${relative(packagesDir, file)} must not touch the kits-state.json ledger`)
    }
  }
  // The plugin owns the policy and bootstraps its SOP skill; it must not import kernel internals.
  assert.ok(existsSync(join(plugins.root, 'src/skill-kits.ts')), 'builtin:skill-kits plugin definition must exist in @helmx/plugins')
  assert.ok(existsSync(join(plugins.root, 'src/skill-kits/engine.ts')), 'companion kit engine must live in @helmx/plugins')
  const skillMd = readFileSync(join(plugins.root, 'src/skill-kits/skill/SKILL.md'), 'utf8')
  assert.ok(skillMd.includes('managedByPlugin: builtin:skill-kits'), 'skill-kits SOP must be managed by builtin:skill-kits')
  // The public identities stay `core:skills.kits_*` (kernel-declared, plugin-delegated); the plugin's own
  // implementation actions are internal and must never be advertised in managed skills.
  for (const token of ['core:skills.kits_status', 'core:skills.kits_record', 'core:skills.kits_export']) {
    assert.ok(skillMd.includes(token), `SOP must document the public identity ${token}`)
  }
  assert.equal(/builtin:skill-kits\./.test(skillMd), false, 'SOP must not reference the internal implementation action ids')
})

test('env mechanism lives only in @helmx/envfabric and the kernel consumes it as a plain dependency', { timeout: 60_000 }, () => {
  const packages = workspacePackages()
  const kernel = packages.find(({ manifest }) => manifest.name === '@helmx/kernel')!
  const envfabric = packages.find(({ manifest }) => manifest.name === '@helmx/envfabric')!
  assert.ok(envfabric, 'missing standalone package @helmx/envfabric')
  // The former `packages/kernel/src/env` directory must not reappear: the EnvFabric mechanism (node registry,
  // remote env, WS gateways, tunnel table, file mutation queue) has exactly one home.
  assert.ok(!existsSync(join(kernel.root, 'src/env')), 'kernel must not carry env mechanism sources')
  assert.ok('@helmx/envfabric' in (kernel.manifest.dependencies ?? {}), 'kernel must declare @helmx/envfabric as a production dependency')
  // Node WS gateways (the only `ws`/`birpc` consumers in the former kernel env directory) moved with the
  // package; the kernel itself must not grow a second WS transport layer.
  for (const dependency of ['ws', 'birpc']) {
    assert.ok(!(dependency in (kernel.manifest.dependencies ?? {})), `kernel must not depend on ${dependency} (node WS gateways belong to @helmx/envfabric)`)
  }
  assert.deepEqual(
    Object.keys(envfabric.manifest.dependencies ?? {}).filter((name) => name.startsWith('@helmx/')).sort(),
    ['@helmx/env-io', '@helmx/protocol'],
    '@helmx/envfabric production dependencies must stay limited to the protocol/env-io contracts',
  )
  // Injection boundary: the kernel never constructs the fabric itself (the Hub injects `createEnvFabric` through
  // the required `KernelRuntimeOptions.execution` factory) and never touches the connection registry — it holds only
  // the narrow `ExecutionTargetPort` / `NodeControlPort` and consumes envfabric for mechanism types/helpers.
  const kernelSources = sourceFiles(join(kernel.root, 'src'))
  for (const file of kernelSources) {
    const code = stripComments(readFileSync(file, 'utf8'))
    assert.ok(!/\bcreateEnvFabric\b/.test(code), `${relative(packagesDir, file)} must not import or call createEnvFabric (inject it through KernelRuntimeOptions.execution)`)
    assert.ok(!/\bNodeRegistry\b/.test(code), `${relative(packagesDir, file)} must not reference the envfabric NodeRegistry (consume the control port instead)`)
  }
  // Transport handles stay inside envfabric: kernel / hub / plugins production code never reference the raw
  // `NodeConnection` type — the control plane consumes frozen `NodeMetadata` and the two explicit upgrade operations.
  for (const name of ['@helmx/kernel', '@helmx/hub', '@helmx/plugins']) {
    const pkg = packages.find(({ manifest }) => manifest.name === name)!
    assert.ok(pkg, `missing standalone package ${name}`)
    for (const file of sourceFiles(join(pkg.root, 'src'))) {
      const code = stripComments(readFileSync(file, 'utf8'))
      assert.ok(!/\bNodeConnection\b/.test(code), `${relative(packagesDir, file)} must not reference the raw envfabric NodeConnection (consume NodeMetadata via the control port)`)
    }
  }
  // The Hub is the single factory owner (one fabric per Hub backs both the kernel and the HTTP node gateways).
  const hub = packages.find(({ manifest }) => manifest.name === '@helmx/hub')!
  assert.ok('@helmx/envfabric' in (hub.manifest.dependencies ?? {}), '@helmx/hub must declare @helmx/envfabric as a production dependency (it injects createEnvFabric)')
  // The listener attaches node gateways only through the control port: no registry access, no direct gateway imports.
  const hubHttp = packages.find(({ manifest }) => manifest.name === '@helmx/hub-http')!
  for (const file of sourceFiles(join(hubHttp.root, 'src'))) {
    const code = stripComments(readFileSync(file, 'utf8'))
    assert.ok(!/attachNodeWsGateway|attachNodeTunnelGateway/.test(code), `${relative(packagesDir, file)} must attach node gateways via NodeControlPort.attach`)
    assert.ok(!/\.registry\b/.test(code), `${relative(packagesDir, file)} must not reach into the envfabric registry`)
  }
})

test('HTTP transport lives only in @helmx/hub-http and the kernel exposes no Web request handler', { timeout: 60_000 }, () => {
  const packages = workspacePackages()
  const kernel = packages.find(({ manifest }) => manifest.name === '@helmx/kernel')!
  const hubHttp = packages.find(({ manifest }) => manifest.name === '@helmx/hub-http')!
  assert.ok(hubHttp, 'missing standalone package @helmx/hub-http')
  // The former `packages/kernel/src/http` directory must not reappear: routing, CORS, auth gate, gzip and the
  // Web Standard handler have exactly one home. The kernel keeps event bus state and request validation only.
  assert.ok(!existsSync(join(kernel.root, 'src/http')), 'kernel must not carry HTTP transport sources')
  assert.ok(!('@helmx/hub-http' in (kernel.manifest.dependencies ?? {})), 'kernel must never depend on @helmx/hub-http in production (hub-http depends on the kernel)')
  assert.deepEqual(
    Object.keys(hubHttp.manifest.dependencies ?? {}).filter((name) => name.startsWith('@helmx/')).sort(),
    ['@helmx/env-io', '@helmx/envfabric', '@helmx/kernel', '@helmx/protocol'],
    '@helmx/hub-http production dependencies must stay limited to the kernel/envfabric/protocol/env-io contracts',
  )
  for (const file of sourceFiles(join(kernel.root, 'src'))) {
    const code = stripComments(readFileSync(file, 'utf8'))
    assert.ok(!/\bcreateHubHandler\b|\bhandleApi\b|\bnode:http\b/.test(code), `${relative(packagesDir, file)} must not define HTTP routing or a node:http listener (lives in @helmx/hub-http)`)
  }
  // SSE is transport too: the event hubs expose only the transport-neutral stream port (`openStream(sink)` handing
  // serialized frames to `@helmx/hub-http`); Web streams, `text/event-stream` headers, keepalive and byte budgets
  // must never creep back into the kernel.
  assert.ok(!existsSync(join(kernel.root, 'src/runtime/sse-stream.ts')), 'kernel must not carry SSE stream transport sources')
  for (const file of sourceFiles(join(kernel.root, 'src/runtime/events'))) {
    const code = stripComments(readFileSync(file, 'utf8'))
    assert.ok(!/\bReadableStream\b|\bResponse\b|\bRequest\b|text\/event-stream/.test(code), `${relative(packagesDir, file)} must stay transport-neutral (SSE framing lives in @helmx/hub-http)`)
  }
  assert.ok(/text\/event-stream/.test(readFileSync(join(hubHttp.root, 'src/sse.ts'), 'utf8')), '@helmx/hub-http must own SSE response framing')
  // The composition root consumes the listener through the public entry only.
  const hub = packages.find(({ manifest }) => manifest.name === '@helmx/hub')!
  assert.ok('@helmx/hub-http' in (hub.manifest.dependencies ?? {}), '@helmx/hub must declare @helmx/hub-http as a production dependency (it starts the listener)')
})

test('config file mechanism lives only in @helmx/env-io and the kernel binds it to config.json behind narrow ports', { timeout: 60_000 }, () => {
  const packages = workspacePackages()
  const kernel = packages.find(({ manifest }) => manifest.name === '@helmx/kernel')!
  const envIo = packages.find(({ manifest }) => manifest.name === '@helmx/env-io')!
  assert.ok(envIo, 'missing standalone package @helmx/env-io')
  // The former `packages/kernel/src/services/config.ts` must not reappear: the locked JSON config file mechanism
  // (in-process file lock, atomic write, write generations + invalidation listeners) has exactly one home.
  assert.ok(!existsSync(join(kernel.root, 'src/services/config.ts')), 'kernel must not carry the config file mechanism')
  assert.ok('@helmx/env-io' in (kernel.manifest.dependencies ?? {}), 'kernel must declare @helmx/env-io as a production dependency')
  // Injection boundary: assembly binds `JsonConfigFile` to `<dataDir>/config.json` and hands kernel consumers only the
  // `ConfigStorePort` / `ModelDefaultsStore` / `PluginPackagesConfigPort` ports; the removed kernel `ConfigService`
  // class must never be referenced again.
  for (const file of sourceFiles(join(kernel.root, 'src'))) {
    const code = stripComments(readFileSync(file, 'utf8'))
    assert.ok(!/\bConfigService\b/.test(code), `${relative(packagesDir, file)} must not reference the removed kernel ConfigService (bind @helmx/env-io JsonConfigFile at assembly and consume it through narrow ports)`)
  }
  // The mechanism itself is pure node:* + sibling env-io modules: it never reaches back into kernel runtime types.
  const mechanism = join(envIo.root, 'src/json-config-file.ts')
  assert.ok(existsSync(mechanism), '@helmx/env-io must own the JsonConfigFile mechanism')
  for (const { specifier } of imports(mechanism)) {
    assert.ok(specifier.startsWith('node:') || specifier.startsWith('./'), `${relative(packagesDir, mechanism)} must stay a pure node:* / sibling-module mechanism (${specifier})`)
  }
})

test('node token policy lives only in @helmx/platform and the kernel consumes it through NodeCredentialPort', { timeout: 60_000 }, () => {
  const packages = workspacePackages()
  const kernel = packages.find(({ manifest }) => manifest.name === '@helmx/kernel')!
  const platform = packages.find(({ manifest }) => manifest.name === '@helmx/platform')!
  assert.ok(platform, 'missing standalone package @helmx/platform')
  // The former `packages/kernel/src/runtime/node-manager/token-registry.ts` must not reappear: issuing, digesting
  // and persisting node join tokens (`config.json.nodes`) is platform policy with exactly one home.
  assert.ok(!existsSync(join(kernel.root, 'src/runtime/node-manager/token-registry.ts')), 'kernel must not carry the node token registry')
  assert.ok(existsSync(join(platform.root, 'src/node-token-service.ts')), '@helmx/platform must own the node token service')
  assert.ok('@helmx/env-io' in (platform.manifest.dependencies ?? {}), '@helmx/platform must declare @helmx/env-io (locked config.json mechanism behind config.json.nodes)')
  const kernelSources = sourceFiles(join(kernel.root, 'src'))
  for (const file of kernelSources) {
    const code = stripComments(readFileSync(file, 'utf8'))
    assert.ok(!/\bNodeTokenRegistry\b/.test(code), `${relative(packagesDir, file)} must not reference the removed kernel NodeTokenRegistry (consume NodeCredentialPort)`)
    assert.ok(!/\bsha256hex\b/.test(code), `${relative(packagesDir, file)} must not digest node tokens itself (the platform owns sha256(nodeId:secret); envfabric's tokenAuthenticator compares)`)
  }
  // Consumer-side port: the node control plane and the EnvFabric authenticator only read digests; the kernel never
  // generates secrets, touches `config.json.nodes`, or owns the plaintext redaction lifecycle.
  const ports = readFileSync(join(kernel.root, 'src/platform-ports.ts'), 'utf8')
  assert.match(ports, /export interface NodeCredentialPort\b/, 'the kernel defines the NodeCredentialPort it consumes')
  const nodeManager = readFileSync(join(kernel.root, 'src/runtime/node-manager.ts'), 'utf8')
  assert.match(nodeManager, /nodeCredentials: NodeCredentialPort/, 'NodeManager is wired with the platform node credential port')
  assert.ok(!/addRedaction\(/.test(stripComments(nodeManager)), 'NodeManager must not manage plaintext redactions itself (the platform service does, through the host port)')
  // Host binding: plaintext secrets minted by the platform join the kernel's global redaction through the factory
  // host ports, bound at assembly together with the publish / writability guard.
  const bootstrap = readFileSync(join(kernel.root, 'src/runtime/runtime-bootstrap.ts'), 'utf8')
  assert.match(ports, /addRedaction\(secret: string\): \(\) => void/, 'PlatformHostPorts carries the redaction registration port')
  assert.match(bootstrap, /addRedaction: \(secret: string\) => \{/, 'bootstrap binds the redaction port handed to the platform factory')
})

test('CLI wrapper installation is Hub product policy; the kernel carries only the CliBinDirectoryPort', { timeout: 60_000 }, () => {
  const packages = workspacePackages()
  const kernel = packages.find(({ manifest }) => manifest.name === '@helmx/kernel')!
  const hub = packages.find(({ manifest }) => manifest.name === '@helmx/hub')!
  // The installer (entrypoint resolution + file IO) and the pure shim formatting have exactly one home: the
  // Hub composition root. The former kernel modules must not reappear.
  assert.ok(!existsSync(join(kernel.root, 'src/runtime/node-manager/cli-bin-installer.ts')), 'kernel must not carry the CLI bin installer')
  assert.ok(!existsSync(join(kernel.root, 'src/runtime/cli-shim.ts')), 'kernel must not carry CLI shim formatting')
  assert.ok(existsSync(join(hub.root, 'src/cli-bin-installer.ts')), 'hub owns the CLI bin installer')
  // Kernel sources never resolve the packaged CLI entrypoint nor format shims; they only run the injected
  // `CliBinDirectoryPort` (KernelRuntimeOptions.cliBin) and consume the returned directory. Raw text scan:
  // `HELMX_CLI_ENTRY` would hide inside a string literal that the comment stripper removes.
  for (const file of sourceFiles(join(kernel.root, 'src'))) {
    const raw = readFileSync(file, 'utf8')
    const code = stripComments(raw)
    assert.ok(!/\b(?:installCliBinDir|buildPosixHostShim|buildWindowsPosixShim|buildWindowsCmdWrapper|shQuote)\b/.test(code), `${relative(packagesDir, file)} must not implement CLI wrapper installation (inject it through KernelRuntimeOptions.cliBin)`)
    assert.ok(!/HELMX_CLI_ENTRY/.test(raw), `${relative(packagesDir, file)} must not resolve the packaged CLI entrypoint (Hub product policy)`)
  }
  // The Hub composition root is the single default injection point for the product's installer.
  const app = stripComments(readFileSync(join(hub.root, 'src/app.ts'), 'utf8'))
  assert.ok(/cliBin:\s*options\.cliBin\s*\?\?\s*installCliBinDir/.test(app), 'createHelmx must inject installCliBinDir as the default cliBin port')
})

test('workspace production dependency graph is acyclic', { timeout: 60_000 }, () => {
  const packages = workspacePackages()
  const graph = new Map(packages.map(({ manifest }) => [manifest.name, Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies })]))
  const visited = new Set<string>()
  const visit = (name: string, stack: string[]): void => {
    assert.ok(!stack.includes(name), `dependency cycle: ${[...stack, name].join(' -> ')}`)
    if (visited.has(name)) return
    for (const dependency of graph.get(name) ?? []) {
      if (graph.has(dependency)) visit(dependency, [...stack, name])
    }
    visited.add(name)
  }
  for (const name of graph.keys()) visit(name, [])
})

function resolveRelativeSource(fromFile: string, specifier: string): string | undefined {
  const base = resolve(dirname(fromFile), specifier)
  const stripped = base.replace(/\.(js|jsx|mjs|cjs)$/, '')
  const candidates = [
    base,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.mjs`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ]
  return candidates.find((candidate) => existsSync(candidate))
}

function collectTransitiveLocalSources(entryFile: string): Set<string> {
  const visited = new Set<string>()
  const queue = [resolve(entryFile)]
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current) || !existsSync(current)) continue
    visited.add(current)
    for (const { specifier } of imports(current)) {
      if (!specifier.startsWith('.')) continue
      const target = resolveRelativeSource(current, specifier)
      if (target && !visited.has(target)) queue.push(target)
    }
  }
  return visited
}

const NODE_BUILTINS = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
])

function isForbiddenBrowserRuntimeImport(specifier: string): string | undefined {
  if (specifier.startsWith('node:')) return `forbidden import of Node builtin module ${specifier}`
  const bare = specifier.split('/')[0]!
  if (NODE_BUILTINS.has(bare)) return `forbidden import of Node builtin module ${specifier}`
  if (specifier.startsWith('@earendil-works/pi-')) return `forbidden import of backend SDK module ${specifier}`
  return undefined
}

test('browser sources and @helmx/protocol/browser transitive closure never import node:* / pi-* / backend entries', { timeout: 60_000 }, () => {
  const violations: string[] = []
  const browserEntry = join(packagesDir, 'protocol/src/browser.ts')
  assert.ok(existsSync(browserEntry), 'missing @helmx/protocol/browser entry file')

  const protocolPluginFile = resolve(packagesDir, 'protocol/src/plugin.ts')
  const protocolUiSchemasFile = resolve(packagesDir, 'protocol/src/ui-schemas.ts')
  const protocolRequestSchemasFile = resolve(packagesDir, 'protocol/src/request-schemas.ts')
  const browserClosure = collectTransitiveLocalSources(browserEntry)
  if (browserClosure.has(protocolPluginFile)) {
    violations.push('protocol/src/browser.ts transitive closure must not reach protocol/src/plugin.ts')
  }
  if (browserClosure.has(protocolUiSchemasFile)) {
    violations.push('protocol/src/browser.ts transitive closure must not reach protocol/src/ui-schemas.ts')
  }
  if (browserClosure.has(protocolRequestSchemasFile)) {
    violations.push('protocol/src/browser.ts transitive closure must not reach protocol/src/request-schemas.ts')
  }
  for (const file of browserClosure) {
    for (const { specifier } of imports(file)) {
      const problem = isForbiddenBrowserRuntimeImport(specifier)
      if (problem) violations.push(`${relative(packagesDir, file)}: ${problem}`)
      if (specifier === 'typebox' || specifier === 'typebox/compile') {
        violations.push(`${relative(packagesDir, file)}: browser entry must not import server-side schema builder/compiler ${specifier}`)
      }
    }
  }

  for (const file of sourceFiles(join(packagesDir, 'ui/src'))) {
    for (const { specifier } of imports(file)) {
      const problem = isForbiddenBrowserRuntimeImport(specifier)
      if (problem) violations.push(`${relative(packagesDir, file)}: ${problem}`)
      if (specifier === '@helmx/protocol') {
        violations.push(`${relative(packagesDir, file)}: must import from @helmx/protocol/browser rather than @helmx/protocol`)
      }
      if (specifier === 'react-markdown' || specifier === 'remark-gfm') {
        violations.push(`${relative(packagesDir, file)}: standalone @helmx/ui must not depend on markdown renderer ${specifier}`)
      }
      if (specifier.endsWith('.css')) {
        violations.push(`${relative(packagesDir, file)}: @helmx/ui TS/TSX must not import CSS directly (keeps tsx --test and SSR loader-free)`)
      }
    }
  }

  for (const file of sourceFiles(join(packagesDir, 'plugin-client/src'))) {
    for (const { specifier } of imports(file)) {
      const problem = isForbiddenBrowserRuntimeImport(specifier)
      if (problem) violations.push(`${relative(packagesDir, file)}: ${problem}`)
      if (specifier === '@helmx/protocol') {
        violations.push(`${relative(packagesDir, file)}: must import from @helmx/protocol/browser rather than @helmx/protocol`)
      }
    }
  }

  const webSrcDir = join(packagesDir, 'web/src')
  for (const file of sourceFiles(webSrcDir)) {
    for (const { specifier } of imports(file)) {
      const problem = isForbiddenBrowserRuntimeImport(specifier)
      if (problem) violations.push(`${relative(packagesDir, file)}: ${problem}`)
      if (specifier === '@helmx/protocol') {
        violations.push(`${relative(packagesDir, file)}: must import from @helmx/protocol/browser rather than @helmx/protocol`)
      }
    }
  }

  assert.deepEqual(violations, [], violations.join('\n'))
})

const REGEX_PREFIX_TOKENS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.Unknown,
  ts.SyntaxKind.OpenParenToken,
  ts.SyntaxKind.OpenBracketToken,
  ts.SyntaxKind.OpenBraceToken,
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.ColonToken,
  ts.SyntaxKind.SemicolonToken,
  ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.TildeToken,
  ts.SyntaxKind.QuestionToken,
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.EqualsGreaterThanToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.CaseKeyword,
  ts.SyntaxKind.ElseKeyword,
  ts.SyntaxKind.DoKeyword,
  ts.SyntaxKind.YieldKeyword,
  ts.SyntaxKind.AwaitKeyword,
  ts.SyntaxKind.TypeOfKeyword,
  ts.SyntaxKind.VoidKeyword,
  ts.SyntaxKind.DeleteKeyword,
])

function scanAnyAndSuppressions(
  file: string,
  text: string,
  suppressionPattern: RegExp,
  violations: string[],
): void {
  const mayHaveSuppression = suppressionPattern.test(text)
  const mayHaveAny = /\bany\b/.test(text)
  if (!mayHaveSuppression && !mayHaveAny) return

  const variant = file.endsWith('.tsx') ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, text)
  const templateBraceDepths: number[] = []
  let prevToken = ts.SyntaxKind.Unknown
  let sawCandidateAny = false

  for (;;) {
    let token = scanner.scan()
    if (token === ts.SyntaxKind.EndOfFileToken) break

    if (token === ts.SyntaxKind.TemplateHead) {
      templateBraceDepths.push(0)
    } else if (token === ts.SyntaxKind.OpenBraceToken) {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1]! += 1
      }
    } else if (token === ts.SyntaxKind.CloseBraceToken && templateBraceDepths.length > 0) {
      if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
        token = scanner.reScanTemplateToken(false)
        if (token === ts.SyntaxKind.TemplateTail) templateBraceDepths.pop()
      } else {
        templateBraceDepths[templateBraceDepths.length - 1]! -= 1
      }
    } else if (
      (token === ts.SyntaxKind.SlashToken || token === ts.SyntaxKind.SlashEqualsToken) &&
      REGEX_PREFIX_TOKENS.has(prevToken)
    ) {
      token = scanner.reScanSlashToken()
    }

    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      if (mayHaveSuppression) {
        const start = scanner.getTokenStart()
        const snippet = text.slice(start, scanner.getTokenEnd())
        const match = suppressionPattern.exec(snippet)
        if (match) {
          violations.push(`${relative(packagesDir, file)}:${lineNumberAt(text, start)}: forbidden use of ${match[0]}`)
        }
      }
      continue
    }

    if (token === ts.SyntaxKind.WhitespaceTrivia || token === ts.SyntaxKind.NewLineTrivia) {
      continue
    }

    if (mayHaveAny && token === ts.SyntaxKind.AnyKeyword && prevToken !== ts.SyntaxKind.DotToken) {
      sawCandidateAny = true
    }

    prevToken = token
  }

  if (sawCandidateAny) {
    // Only files containing a non-property `any` token parse AST to exclude object keys / JSX text.
    const source = parseNoParentAst(file)
    const visit = (node: ts.Node): void => {
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
        violations.push(`${relative(packagesDir, file)}:${line + 1}: forbidden use of explicit any type (as any / : any / <any>)`)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
}

test('all workspace packages/*/src contain zero any types and zero TS suppression directives', { timeout: 60_000 }, () => {
  const violations: string[] = []
  const suppressionPattern = /@(?:ts-ignore|ts-expect-error|ts-nocheck)\b/

  for (const { root } of workspacePackages()) {
    for (const file of sourceFiles(join(root, 'src'))) {
      scanAnyAndSuppressions(file, readCachedText(file), suppressionPattern, violations)
    }
  }

  assert.deepEqual(violations, [], violations.join('\n'))
})

test('sibling package tests never import ../../kernel/src/ across package boundaries', { timeout: 60_000 }, () => {
  const violations: string[] = []
  const kernelSrcRoot = resolve(packagesDir, 'kernel/src')
  for (const pkgName of ['plugins', 'hub', 'cli', 'web', 'ui', 'plugin-client']) {
    const pkgTestDir = join(packagesDir, pkgName, 'test')
    for (const file of sourceFiles(pkgTestDir)) {
      const rawText = readCachedText(file)
      if (!rawText.includes('kernel/src') && !rawText.includes('kernel\\src')) continue
      for (const { specifier } of imports(file)) {
        if (!specifier.startsWith('.')) continue
        const targetPath = resolve(dirname(file), specifier)
        const relToKernelSrc = relative(kernelSrcRoot, targetPath)
        if (!isAbsolute(relToKernelSrc) && relToKernelSrc !== '..' && !relToKernelSrc.startsWith(`..${sep}`)) {
          violations.push(
            `${relative(packagesDir, file)}: forbidden cross-package import into kernel/src (${specifier}); use @helmx/kernel or @helmx/kernel/testing`,
          )
        }
      }
      if (/(?:\.\.[/\\])+kernel[/\\]src\b/.test(rawText)) {
        violations.push(
          `${relative(packagesDir, file)}: forbidden relative reference to kernel/src; use @helmx/kernel or @helmx/kernel/testing`,
        )
      }
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'))
})
