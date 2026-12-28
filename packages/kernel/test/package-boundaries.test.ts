import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import ts from 'typescript'
import { hasFlatPluginClient } from '../../../scripts/lib/prune-dist.mjs'

const packagesDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

interface PackageManifest {
  name: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  exports?: string | Record<string, unknown>
}

interface WorkspacePkg {
  root: string
  manifest: PackageManifest
}

const packages: WorkspacePkg[] = readdirSync(packagesDir, { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(join(packagesDir, e.name, 'package.json')))
  .map((e) => {
    const root = join(packagesDir, e.name)
    return { root, manifest: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as PackageManifest }
  })

const pkgByName = new Map(packages.map((p) => [p.manifest.name, p]))
const requirePkg = (name: string): WorkspacePkg => {
  const pkg = pkgByName.get(name)
  assert.ok(pkg, `missing standalone package ${name}`)
  return pkg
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
interface ModuleEdge { specifier: string; typeOnly: boolean; deferred: boolean }
const importsCache = new Map<string, ModuleEdge[]>()

function readCachedText(file: string): string {
  let text = textCache.get(file)
  if (text === undefined) {
    text = readFileSync(file, 'utf8')
    textCache.set(file, text)
  }
  return text
}

function parseNoParentAst(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readCachedText(file), ts.ScriptTarget.Latest, false)
}

function lineNumberAt(text: string, pos: number): number {
  let line = 1
  for (let idx = -1; (idx = text.indexOf('\n', idx + 1)) !== -1 && idx < pos; ) line += 1
  return line
}

function imports(file: string): ModuleEdge[] {
  const cached = importsCache.get(file)
  if (cached) return cached
  const result: ModuleEdge[] = []
  const add = (node: ts.Node | undefined, typeOnly = false, deferred = false) => {
    if (node && ts.isStringLiteralLike(node)) result.push({ specifier: node.text, typeOnly, deferred })
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const bindings = clause?.namedBindings
      const onlyTypes = !clause?.name && bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every((e) => e.isTypeOnly)
      add(node.moduleSpecifier, clause?.isTypeOnly || onlyTypes)
    } else if (ts.isExportDeclaration(node)) {
      const bindings = node.exportClause
      const onlyTypes = bindings && ts.isNamedExports(bindings) && bindings.elements.length > 0 && bindings.elements.every((e) => e.isTypeOnly)
      add(node.moduleSpecifier, node.isTypeOnly || onlyTypes)
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, node.isTypeOnly)
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal, true)
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      add(node.arguments[0], false, true)
    }
    ts.forEachChild(node, visit)
  }
  const source = parseNoParentAst(file)
  if (/\b(?:import|require)\s*\(/.test(source.text)) visit(source)
  else for (const st of source.statements) {
    if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st) || ts.isImportEqualsDeclaration(st)) visit(st)
  }
  importsCache.set(file, result)
  return result
}

function assertAcyclic(graph: Map<string, string[]>): void {
  const visited = new Set<string>()
  const visit = (name: string, stack: string[]): void => {
    assert.ok(!stack.includes(name), `dependency cycle: ${[...stack, name].join(' -> ')}`)
    if (visited.has(name)) return
    for (const dep of graph.get(name) ?? []) if (graph.has(dep)) visit(dep, [...stack, name])
    visited.add(name)
  }
  for (const name of graph.keys()) visit(name, [])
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

const packageName = (spec: string) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!)
const prodDeps = (m: PackageManifest) => ({ ...m.dependencies, ...m.peerDependencies, ...m.optionalDependencies })
const helmxDeps = (m: PackageManifest) => Object.keys(m.dependencies ?? {}).filter((n) => n.startsWith('@helmx/')).sort()

function hasPublicExport(manifest: PackageManifest, specifier: string): boolean {
  const subpath = specifier === manifest.name ? '.' : `.${specifier.slice(manifest.name.length)}`
  const exports = manifest.exports
  if (exports === undefined || typeof exports === 'string') return subpath === '.'
  const keys = Object.keys(exports)
  if (keys.length === 0) return false
  if (!keys.some((k) => k.startsWith('.'))) return subpath === '.'
  return Object.entries(exports).some(([key, value]) => {
    if (value === null) return false
    const star = key.indexOf('*')
    return star === -1 ? key === subpath : subpath.startsWith(key.slice(0, star)) && subpath.endsWith(key.slice(star + 1))
  })
}

function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``')
}

test('workspace packages and static runtime modules maintain acyclic dependencies and public-export boundaries', () => {
  for (const name of ['@helmx/kernel', '@helmx/platform', '@helmx/plugins', '@helmx/hub', '@helmx/hub-http', '@helmx/ui', '@helmx/plugin-client', '@helmx/plugin-build', '@helmx/env-io', '@helmx/envfabric']) {
    requirePkg(name)
  }
  const violations: string[] = []
  for (const { root, manifest } of packages) {
    const dependencies = prodDeps(manifest)
    if (manifest.name !== '@helmx/test-kit' && '@helmx/test-kit' in dependencies) {
      violations.push(`${manifest.name}: production dependencies must not include @helmx/test-kit`)
    }
    if (manifest.name === '@helmx/plugins') {
      for (const devOnly of ['@helmx/plugin-client', '@helmx/ui']) {
        if (devOnly in dependencies) violations.push(`@helmx/plugins: ${devOnly} must stay in devDependencies`)
      }
    }
    for (const name of forbidden[manifest.name] ?? []) {
      if (name in dependencies) violations.push(`${manifest.name}: forbidden dependency ${name}`)
    }
    const modules = new Map<string, string[]>()
    for (const file of sourceFiles(join(root, 'src'))) {
      const edges: string[] = []
      modules.set(relative(root, file), edges)
      const sourcePath = relative(root, file).replaceAll(sep, '/')
      const isPluginsBrowserClient = manifest.name === '@helmx/plugins' && (/^src\/[^/]+\/client\//.test(sourcePath) ||
        (/^src\/[^/]+\/[^/]+\.tsx$/.test(sourcePath) && hasFlatPluginClient(dirname(file))))
      for (const { specifier, typeOnly, deferred } of imports(file)) {
        const label = `${relative(packagesDir, file)}: ${specifier}`
        if (isAbsolute(specifier) || specifier.startsWith('file:')) {
          violations.push(`${label} absolute path bypasses package entry`)
          continue
        }
        if (specifier.startsWith('.')) {
          const target = relative(root, resolve(dirname(file), specifier))
          if (!typeOnly && !deferred) {
            const source = resolveRelativeSource(file, specifier)
            if (source) edges.push(relative(root, source))
          }
          if (isAbsolute(target) || target === '..' || target.startsWith(`..${sep}`)) violations.push(`${label} relative path crosses package boundary`)
          continue
        }
        const target = packageName(specifier)
        if (!target.startsWith('@helmx/')) continue
        if (target === '@helmx/test-kit' && manifest.name !== '@helmx/test-kit') violations.push(`${label} production source must not import @helmx/test-kit`)
        if ((forbidden[manifest.name] ?? []).includes(target)) violations.push(`${label} reverse dependency`)
        if (manifest.name === '@helmx/test-kit') {
          if (!typeOnly) violations.push(`${label} @helmx/test-kit only allows import type for cross-package references`)
        } else if (isPluginsBrowserClient && (target === '@helmx/plugin-client' || target === '@helmx/ui')) {
          if (!(target in (manifest.devDependencies ?? {}))) violations.push(`${label} undeclared devDependency ${target}`)
        } else if (target !== manifest.name && !(target in dependencies)) {
          violations.push(`${label} undeclared production dependency`)
        }
        if (/^@helmx\/[^/]+\/testing$/.test(specifier)) violations.push(`${label} production source must not import test-only subpath ${specifier}`)
        if (/\/src(?:\/|$)/.test(specifier)) violations.push(`${label} imports private source code`)
        const targetManifest = pkgByName.get(target)?.manifest
        if (targetManifest && !hasPublicExport(targetManifest, specifier)) violations.push(`${label} not imported via public exports`)
      }
    }
    assertAcyclic(modules)
  }
  assert.deepEqual(violations, [], violations.join('\n'))
  assertAcyclic(new Map(packages.map(({ manifest }) => [manifest.name, Object.keys({ ...prodDeps(manifest), ...manifest.devDependencies })])))
})

test('mechanism & policy ownership boundaries (plugins, skill-kits, envfabric, hub-http, env-io, platform, cli-bin)', () => {
  const kernel = requirePkg('@helmx/kernel')
  const plugins = requirePkg('@helmx/plugins')
  const envfabric = requirePkg('@helmx/envfabric')
  const hub = requirePkg('@helmx/hub')
  const hubHttp = requirePkg('@helmx/hub-http')
  const envIo = requirePkg('@helmx/env-io')
  const platform = requirePkg('@helmx/platform')
  const kernelDeps = kernel.manifest.dependencies ?? {}
  const kernelSources = sourceFiles(join(kernel.root, 'src'))

  // Absent kernel paths & forbidden kernel dependencies
  for (const p of [
    'src/builtin-plugins', 'src/services/kit-sync-service.ts', 'src/runtime/core-skills/skill-kits.ts',
    'src/env', 'src/http', 'src/runtime/sse-stream.ts', 'src/services/config.ts',
    'src/runtime/node-manager/token-registry.ts', 'src/runtime/node-manager/cli-bin-installer.ts', 'src/runtime/cli-shim.ts',
  ]) {
    assert.ok(!existsSync(join(kernel.root, p)), `kernel must not carry ${p}`)
  }
  for (const dep of ['mermaid', 'cron-parser', 'esbuild', 'react', 'react-dom', 'lucide-react', 'ws', 'birpc', '@helmx/hub-http']) {
    assert.ok(!(dep in kernelDeps), `kernel must not depend on ${dep}`)
  }
  for (const dep of ['@helmx/envfabric', '@helmx/env-io']) {
    assert.ok(dep in kernelDeps, `kernel must declare ${dep}`)
  }

  // Exact @helmx/* production dependency sets
  assert.deepEqual(helmxDeps(envfabric.manifest), ['@helmx/env-io', '@helmx/protocol'])
  assert.deepEqual(helmxDeps(hubHttp.manifest), ['@helmx/env-io', '@helmx/envfabric', '@helmx/kernel', '@helmx/protocol'])
  assert.ok('@helmx/envfabric' in (hub.manifest.dependencies ?? {}))
  assert.ok('@helmx/hub-http' in (hub.manifest.dependencies ?? {}))
  assert.ok('@helmx/env-io' in (platform.manifest.dependencies ?? {}))

  // Single-scan kernel source assertions
  const forbiddenKernelCode: Array<[RegExp, string]> = [
    [/\b(?:KitSyncService|KitSyncEngine|kit_manifest_invalid|kit_export_secret|SKILL_KITS_SKILL_MD)\b/, 'companion kit policy'],
    [/\bcreateEnvFabric\b/, 'createEnvFabric (inject via KernelRuntimeOptions.execution)'],
    [/\bNodeRegistry\b/, 'NodeRegistry (consume control port)'],
    [/\bcreateHubHandler\b|\bhandleApi\b|\bnode:http\b/, 'HTTP routing / node:http'],
    [/\bConfigService\b/, 'removed ConfigService'],
    [/\bNodeTokenRegistry\b/, 'removed NodeTokenRegistry'],
    [/\bsha256hex\b/, 'node token digesting (belongs to @helmx/platform)'],
    [/\b(?:installCliBinDir|buildPosixHostShim|buildWindowsPosixShim|buildWindowsCmdWrapper|shQuote)\b/, 'CLI wrapper installation'],
  ]
  for (const file of kernelSources) {
    const raw = readCachedText(file)
    const code = stripComments(raw)
    const rel = relative(packagesDir, file)
    for (const [pattern, reason] of forbiddenKernelCode) {
      assert.ok(!pattern.test(code), `${rel} must not contain ${reason}`)
    }
    if (!file.endsWith('runtime-host-backend.ts')) assert.ok(!code.includes('kits-state.json'), `${rel} must not touch kits-state.json`)
    assert.ok(!/HELMX_CLI_ENTRY/.test(raw), `${rel} must not resolve HELMX_CLI_ENTRY`)
  }

  // Companion skill-kits in @helmx/plugins
  assert.ok(existsSync(join(plugins.root, 'src/skill-kits.ts')))
  assert.ok(existsSync(join(plugins.root, 'src/skill-kits/engine.ts')))
  assert.ok(existsSync(join(plugins.root, 'src/skill-kits/contract.ts')))

  // Raw NodeConnection never leaks into kernel/hub/plugins; hub-http attaches only via NodeControlPort
  for (const name of ['@helmx/kernel', '@helmx/hub', '@helmx/plugins']) {
    for (const file of sourceFiles(join(requirePkg(name).root, 'src'))) {
      assert.ok(!/\bNodeConnection\b/.test(stripComments(readCachedText(file))), `${relative(packagesDir, file)} must not reference NodeConnection`)
    }
  }
  for (const file of sourceFiles(join(hubHttp.root, 'src'))) {
    const code = stripComments(readCachedText(file))
    assert.ok(!/attachNodeWsGateway|attachNodeTunnelGateway/.test(code), `${relative(packagesDir, file)} must attach via NodeControlPort.attach`)
    assert.ok(!/\.registry\b/.test(code), `${relative(packagesDir, file)} must not reach into envfabric registry`)
  }

  // SSE transport neutrality & ownership
  for (const file of sourceFiles(join(kernel.root, 'src/runtime/events'))) {
    assert.ok(!/\bReadableStream\b|\bResponse\b|\bRequest\b|text\/event-stream/.test(stripComments(readCachedText(file))), `${relative(packagesDir, file)} must stay transport-neutral`)
  }
  assert.ok(/text\/event-stream/.test(readCachedText(join(hubHttp.root, 'src/sse.ts'))))

  // JsonConfigFile purity in @helmx/env-io
  const jsonConfig = join(envIo.root, 'src/json-config-file.ts')
  assert.ok(existsSync(jsonConfig))
  for (const { specifier } of imports(jsonConfig)) {
    assert.ok(specifier.startsWith('node:') || specifier.startsWith('./'), `${relative(packagesDir, jsonConfig)} must stay pure (${specifier})`)
  }

  // NodeCredentialPort + redaction binding + Hub cliBin injection
  assert.ok(existsSync(join(platform.root, 'src/node-token-service.ts')))
  const ports = readCachedText(join(kernel.root, 'src/platform-ports.ts'))
  assert.match(ports, /export interface NodeCredentialPort\b/)
  assert.match(ports, /addRedaction\(secret: string\): \(\) => void/)
  const nodeManager = readCachedText(join(kernel.root, 'src/runtime/node-manager.ts'))
  assert.match(nodeManager, /nodeCredentials: NodeCredentialPort/)
  assert.ok(!/addRedaction\(/.test(stripComments(nodeManager)))
  assert.match(readCachedText(join(kernel.root, 'src/runtime/runtime-bootstrap.ts')), /addRedaction: \(secret: string\) => \{/)
  assert.ok(existsSync(join(hub.root, 'src/cli-bin-installer.ts')))
  assert.ok(/cliBin:\s*options\.cliBin\s*\?\?\s*installCliBinDir/.test(stripComments(readCachedText(join(hub.root, 'src/app.ts')))))
})

function resolveRelativeSource(fromFile: string, specifier: string): string | undefined {
  const base = resolve(dirname(fromFile), specifier)
  const stripped = base.replace(/\.(js|jsx|mjs|cjs)$/, '')
  return [base, `${stripped}.ts`, `${stripped}.tsx`, `${stripped}.mts`, `${stripped}.mjs`, join(base, 'index.ts'), join(base, 'index.tsx')].find(existsSync)
}

function collectTransitiveLocalSources(entryFile: string, runtimeOnly = false): Set<string> {
  const visited = new Set<string>()
  const queue = [resolve(entryFile)]
  while (queue.length > 0) {
    const current = queue.pop()!
    if (visited.has(current) || !existsSync(current)) continue
    visited.add(current)
    for (const { specifier, typeOnly } of imports(current)) {
      if (runtimeOnly && typeOnly) continue
      if (!specifier.startsWith('.')) continue
      const target = resolveRelativeSource(current, specifier)
      if (target && !visited.has(target)) queue.push(target)
    }
  }
  return visited
}

const NODE_BUILTINS = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto', 'dgram',
  'diagnostics_channel', 'dns', 'domain', 'events', 'fs', 'http', 'http2', 'https', 'inspector', 'module',
  'net', 'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'repl', 'stream',
  'string_decoder', 'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib',
])

function isForbiddenBrowserRuntimeImport(specifier: string): string | undefined {
  if (specifier.startsWith('node:') || NODE_BUILTINS.has(specifier.split('/')[0]!)) return `forbidden Node builtin ${specifier}`
  if (specifier.startsWith('@earendil-works/pi-')) return `forbidden backend SDK ${specifier}`
  return undefined
}

test('browser sources and @helmx/protocol/browser transitive closure never import node:* / pi-* / backend entries', () => {
  const violations: string[] = []
  const browserEntry = join(packagesDir, 'protocol/src/browser.ts')
  assert.ok(existsSync(browserEntry), 'missing @helmx/protocol/browser entry file')
  const browserClosure = collectTransitiveLocalSources(browserEntry)
  // Browser DTOs derive their types from pure JSON schemas. No validator or schema table ships to the browser.
  const runtimeClosure = collectTransitiveLocalSources(browserEntry, true)
  for (const name of ['plugin', 'schema', 'core-ops/index']) {
    if (browserClosure.has(resolve(packagesDir, `protocol/src/${name}.ts`))) violations.push(`protocol/browser must not depend on ${name}`)
  }
  for (const name of ['ui-schemas', 'request-schemas', 'conversation-schemas', 'action-schemas', 'event-schemas', 'wire']) {
    if (runtimeClosure.has(resolve(packagesDir, `protocol/src/${name}.ts`))) violations.push(`protocol/browser must not load ${name}`)
  }
  for (const file of browserClosure) {
    for (const { specifier } of imports(file)) {
      const problem = isForbiddenBrowserRuntimeImport(specifier)
      if (problem) violations.push(`${relative(packagesDir, file)}: ${problem}`)
      if (specifier === 'typebox' || specifier.startsWith('typebox/')) {
        violations.push(`${relative(packagesDir, file)}: browser entry must not import ${specifier}`)
      }
    }
  }
  for (const pkgRel of ['ui/src', 'plugin-client/src', 'web/src']) {
    for (const file of sourceFiles(join(packagesDir, pkgRel))) {
      for (const { specifier } of imports(file)) {
        const problem = isForbiddenBrowserRuntimeImport(specifier)
        if (problem) violations.push(`${relative(packagesDir, file)}: ${problem}`)
        if (specifier === '@helmx/protocol') violations.push(`${relative(packagesDir, file)}: must import @helmx/protocol/browser`)
        if (pkgRel === 'ui/src') {
          if (specifier === 'react-markdown' || specifier === 'remark-gfm') violations.push(`${relative(packagesDir, file)}: @helmx/ui must not depend on ${specifier}`)
          if (specifier.endsWith('.css')) violations.push(`${relative(packagesDir, file)}: @helmx/ui TS/TSX must not import CSS directly`)
        }
      }
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'))
})

const REGEX_PREFIX_TOKENS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.Unknown, ts.SyntaxKind.OpenParenToken, ts.SyntaxKind.OpenBracketToken, ts.SyntaxKind.OpenBraceToken,
  ts.SyntaxKind.CommaToken, ts.SyntaxKind.ColonToken, ts.SyntaxKind.SemicolonToken, ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.TildeToken, ts.SyntaxKind.QuestionToken, ts.SyntaxKind.EqualsToken, ts.SyntaxKind.EqualsGreaterThanToken,
  ts.SyntaxKind.PlusEqualsToken, ts.SyntaxKind.MinusEqualsToken, ts.SyntaxKind.AsteriskEqualsToken, ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.ReturnKeyword, ts.SyntaxKind.ThrowKeyword, ts.SyntaxKind.CaseKeyword, ts.SyntaxKind.ElseKeyword,
  ts.SyntaxKind.DoKeyword, ts.SyntaxKind.YieldKeyword, ts.SyntaxKind.AwaitKeyword, ts.SyntaxKind.TypeOfKeyword,
  ts.SyntaxKind.VoidKeyword, ts.SyntaxKind.DeleteKeyword,
])

function scanAnyAndSuppressions(file: string, text: string, suppressionPattern: RegExp, violations: string[]): void {
  const mayHaveSuppression = suppressionPattern.test(text)
  const mayHaveAny = /\bany\b/.test(text)
  if (!mayHaveSuppression && !mayHaveAny) return
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, file.endsWith('.tsx') ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard, text)
  const templateBraceDepths: number[] = []
  let prevToken = ts.SyntaxKind.Unknown
  let sawCandidateAny = false

  for (;;) {
    let token = scanner.scan()
    if (token === ts.SyntaxKind.EndOfFileToken) break
    if (token === ts.SyntaxKind.TemplateHead) templateBraceDepths.push(0)
    else if (token === ts.SyntaxKind.OpenBraceToken && templateBraceDepths.length > 0) templateBraceDepths[templateBraceDepths.length - 1]! += 1
    else if (token === ts.SyntaxKind.CloseBraceToken && templateBraceDepths.length > 0) {
      if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
        token = scanner.reScanTemplateToken(false)
        if (token === ts.SyntaxKind.TemplateTail) templateBraceDepths.pop()
      } else {
        templateBraceDepths[templateBraceDepths.length - 1]! -= 1
      }
    } else if ((token === ts.SyntaxKind.SlashToken || token === ts.SyntaxKind.SlashEqualsToken) && REGEX_PREFIX_TOKENS.has(prevToken)) {
      token = scanner.reScanSlashToken()
    }

    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      if (mayHaveSuppression) {
        const start = scanner.getTokenStart()
        const match = suppressionPattern.exec(text.slice(start, scanner.getTokenEnd()))
        if (match) violations.push(`${relative(packagesDir, file)}:${lineNumberAt(text, start)}: forbidden use of ${match[0]}`)
      }
      continue
    }
    if (token === ts.SyntaxKind.WhitespaceTrivia || token === ts.SyntaxKind.NewLineTrivia) continue
    if (mayHaveAny && token === ts.SyntaxKind.AnyKeyword && prevToken !== ts.SyntaxKind.DotToken) sawCandidateAny = true
    prevToken = token
  }

  if (sawCandidateAny) {
    const source = parseNoParentAst(file)
    const visit = (node: ts.Node): void => {
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
        violations.push(`${relative(packagesDir, file)}:${line + 1}: forbidden use of explicit any type`)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
}

test('all workspace packages/*/src contain zero any types/TS suppressions and sibling tests never import kernel/src', () => {
  const violations: string[] = []
  const suppressionPattern = /@(?:ts-ignore|ts-expect-error|ts-nocheck)\b/
  for (const { root } of packages) {
    for (const file of sourceFiles(join(root, 'src'))) {
      scanAnyAndSuppressions(file, readCachedText(file), suppressionPattern, violations)
    }
  }
  const kernelSrcRoot = resolve(packagesDir, 'kernel/src')
  for (const pkgName of ['plugins', 'hub', 'cli', 'web', 'ui', 'plugin-client']) {
    for (const file of sourceFiles(join(packagesDir, pkgName, 'test'))) {
      const rawText = readCachedText(file)
      if (!rawText.includes('kernel/src') && !rawText.includes('kernel\\src')) continue
      for (const { specifier } of imports(file)) {
        if (!specifier.startsWith('.')) continue
        const relToKernelSrc = relative(kernelSrcRoot, resolve(dirname(file), specifier))
        if (!isAbsolute(relToKernelSrc) && relToKernelSrc !== '..' && !relToKernelSrc.startsWith(`..${sep}`)) {
          violations.push(`${relative(packagesDir, file)}: forbidden cross-package import into kernel/src (${specifier})`)
        }
      }
      if (/(?:\.\.[/\\])+kernel[/\\]src\b/.test(rawText)) {
        violations.push(`${relative(packagesDir, file)}: forbidden relative reference to kernel/src`)
      }
    }
  }
  assert.deepEqual(violations, [], violations.join('\n'))
})
