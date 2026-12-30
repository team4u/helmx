import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HelmxError, type PluginClientNpmRoot } from '@helmx/protocol'
import { compilePluginClientModule } from '../../src/client-compiler.js'

export function writeJson(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

export const readJson = <T = Record<string, unknown>>(filePath: string): T => JSON.parse(readFileSync(filePath, 'utf8')) as T

export function writeFiles(root: string, files: Record<string, string>): void {
  mkdirSync(root, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
}

export function writeFakePkg(nodeModulesDir: string, name: string, files: Record<string, string>, pkgJsonExtra: Record<string, unknown> = {}): string {
  const pkgDir = join(nodeModulesDir, ...name.split('/'))
  writeJson(join(pkgDir, 'package.json'), { name, version: '1.0.0', type: 'module', main: './index.js', ...pkgJsonExtra })
  writeFiles(pkgDir, files)
  return pkgDir
}

export async function evalBundle(code: string): Promise<Record<string, unknown>> {
  return (await import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}#${Math.random()}`)) as Record<string, unknown>
}

export const PLUGIN_SRC = (id: string, version = '0.1.0'): string =>
  `export default { id: '${id}', version: '${version}', definePlugin(ctx) { ctx.action({ id: 'ping', description: 'probe', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', properties: { pong: { type: 'boolean' } }, required: ['pong'], additionalProperties: false }, handler: () => ({ pong: true }) }) } }\n`

export function writeLocalPlugin(parent: string, id: string, version = '0.1.0'): string {
  const dir = join(parent, id)
  writeJson(join(dir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id, version, main: 'index.mjs' })
  writeFileSync(join(dir, 'index.mjs'), PLUGIN_SRC(id, version))
  return dir
}

export function writeMinimalTsPlugin(parentDir: string, id: string, extraFiles: Record<string, string> = {}): string {
  const dir = join(parentDir, id)
  writeJson(join(dir, 'plugin.json'), { sdk: { min: 1, max: 1 }, id, main: 'index.ts' })
  writeFiles(dir, { 'index.ts': `export default { id: '${id}', definePlugin() {} }\n`, ...extraFiles })
  return dir
}

export function readPluginVersionFromDir(dir: string): string {
  const manifest = join(dir, 'plugin.json')
  return existsSync(manifest) ? (readJson<{ version?: string }>(manifest).version ?? '') : ''
}

export function listFilesRecursive(root: string, prefix = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) out.push(...listFilesRecursive(join(root, entry.name), rel))
    else if (entry.isFile()) out.push(rel)
  }
  return out.sort()
}

const isHelmxMatch = (err: unknown, code?: string, status?: number, pattern?: RegExp): err is HelmxError =>
  err instanceof HelmxError
  && (code === undefined || err.code === code)
  && (status === undefined || err.status === status)
  && (pattern === undefined || pattern.test(err.message))

export function assertThrowsHelmx(fn: () => unknown, code?: string, status?: number, pattern?: RegExp, msg?: string): HelmxError {
  let caught: unknown
  try { fn() } catch (err) { caught = err }
  assert.ok(isHelmxMatch(caught, code, status, pattern), msg ?? `expected HelmxError(${code ?? '*'}, ${status ?? '*'}), got ${String(caught)}`)
  return caught
}

export async function assertRejectsHelmx(fnOrPromise: (() => Promise<unknown>) | Promise<unknown>, code?: string, status?: number, pattern?: RegExp, msg?: string): Promise<HelmxError> {
  let caught: unknown
  try { await (typeof fnOrPromise === 'function' ? fnOrPromise() : fnOrPromise) } catch (err) { caught = err }
  assert.ok(isHelmxMatch(caught, code, status, pattern), msg ?? `expected HelmxError(${code ?? '*'}, ${status ?? '*'}), got ${String(caught)}`)
  return caught
}

export const assertCompileFails = (pluginId: string, clientRoot: string, entry: string, cacheDir: string, pattern: RegExp, npmRoots?: readonly PluginClientNpmRoot[], msg?: string): Promise<HelmxError> =>
  assertRejectsHelmx(() => compilePluginClientModule(pluginId, clientRoot, entry, cacheDir, npmRoots ? { npmRoots } : undefined), 'client_compile_failed', undefined, pattern, msg)
