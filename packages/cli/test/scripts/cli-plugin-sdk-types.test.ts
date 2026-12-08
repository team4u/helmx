/**
 * Standalone `tsc --noEmit` verification for `helmx plugins init` templates (`minimal`, `full`, `app`)
 * outside the monorepo (both pure-shim offline mode and coexistence with real `@types/react` + `@types/node`).
 *
 * Lives under `cli/test/scripts` (integration tier) so heavyweight TypeScript typechecking does not
 * block `pnpm test:unit`, while still running on every `pnpm test:all` / `pnpm verify` / `pnpm check:changed`.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, realpathSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeCliEnv, runCliCaptured, useTempDir } from '../helpers/cli-harness.js'

const cliRequire = createRequire(import.meta.url)
const tscCliScript = cliRequire.resolve('typescript/bin/tsc')
const cliTestRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

interface TsDiagnosticLike {
  file?: { fileName: string; getLineAndCharacterOfPosition: (pos: number) => { line: number; character: number } }
  start?: number
  code: number
  messageText: unknown
}
interface TsLike {
  sys: {
    fileExists: (p: string) => boolean
    readFile: (p: string) => string | undefined
    readDirectory: (...args: unknown[]) => string[]
  }
  readConfigFile: (p: string, readFile: (p: string) => string | undefined) => { config?: unknown; error?: TsDiagnosticLike }
  parseJsonConfigFileContent: (
    json: unknown,
    host: unknown,
    basePath: string,
  ) => { options: Record<string, unknown>; fileNames: string[]; errors: TsDiagnosticLike[] }
  createCompilerHost: (options: Record<string, unknown>) => {
    getSourceFile: (fileName: string, languageVersionOrOptions: unknown, ...rest: unknown[]) => unknown
  }
  createSourceFile: (fileName: string, sourceText: string, languageVersionOrOptions: unknown) => unknown
  createProgram: (rootNames: string[], options: Record<string, unknown>, host: unknown, oldProgram?: unknown) => unknown
  getPreEmitDiagnostics: (program: unknown) => TsDiagnosticLike[]
  flattenDiagnosticMessageText: (msg: unknown, newLine: string) => string
}

let cachedTs: TsLike | undefined
const sharedLibSourceFiles = new Map<string, unknown>()

function runTscNoEmitInProcess(
  tsconfigPath: string,
  opts?: {
    oldProgram?: unknown
    fileOverrides?: ReadonlyMap<string, string>
  },
): { status: number; stdout: string; stderr: string; program?: unknown } {
  cachedTs ??= cliRequire('typescript') as TsLike
  const ts = cachedTs
  const configRes = ts.readConfigFile(tsconfigPath, ts.sys.readFile)
  if (configRes.error) {
    return { status: 1, stdout: '', stderr: ts.flattenDiagnosticMessageText(configRes.error.messageText, '\n') }
  }
  const parsed = ts.parseJsonConfigFileContent(configRes.config, ts.sys, path.dirname(tsconfigPath))
  const options = { ...parsed.options, noEmit: true }
  const host = ts.createCompilerHost(options)
  const origGetSourceFile = host.getSourceFile.bind(host)
  const overrides = opts?.fileOverrides
  const normalizedOverrides = overrides
    ? new Map(Array.from(overrides.entries(), ([k, v]) => [path.resolve(k), v]))
    : undefined
  host.getSourceFile = (fileName, languageVersionOrOptions, ...rest) => {
    if (normalizedOverrides) {
      const overrideText = normalizedOverrides.get(path.resolve(fileName))
      if (overrideText !== undefined) {
        return ts.createSourceFile(fileName, overrideText, languageVersionOrOptions)
      }
    }
    const isLib = fileName.includes('/typescript/lib/lib.') || fileName.includes('\\typescript\\lib\\lib.')
    if (isLib) {
      const langKey =
        typeof languageVersionOrOptions === 'object' && languageVersionOrOptions !== null
          ? JSON.stringify(languageVersionOrOptions)
          : String(languageVersionOrOptions)
      const cacheKey = `${fileName}:${langKey}`
      const hit = sharedLibSourceFiles.get(cacheKey)
      if (hit !== undefined) return hit
      const sf = origGetSourceFile(fileName, languageVersionOrOptions, ...rest)
      if (sf !== undefined) sharedLibSourceFiles.set(cacheKey, sf)
      return sf
    }
    return origGetSourceFile(fileName, languageVersionOrOptions, ...rest)
  }
  const program = ts.createProgram(parsed.fileNames, options, host, opts?.oldProgram)
  const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)]
  if (diagnostics.length === 0) {
    return { status: 0, stdout: '', stderr: '', program }
  }
  const formatted = diagnostics
    .map((d) => {
      const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n')
      if (d.file && typeof d.start === 'number') {
        const { line, character } = d.file.getLineAndCharacterOfPosition(d.start)
        return `${d.file.fileName}(${line + 1},${character + 1}): error TS${d.code}: ${msg}`
      }
      return `error TS${d.code}: ${msg}`
    })
    .join('\n')
  return { status: 1, stdout: formatted, stderr: '', program }
}

function runTscNoEmitAsync(
  tsconfigPath: string,
  cwd: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tscCliScript, '--noEmit', '-p', tsconfigPath], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`tsc --noEmit timed out after 50s in ${cwd}\n${stdout}\n${stderr}`))
    }, 50_000)
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

function assertNoAncestorNodeModules(dir: string): void {
  let cur = path.resolve(dir)
  for (;;) {
    assert.equal(existsSync(path.join(cur, 'node_modules')), false, `expected isolated temp dir without ancestor node_modules at ${cur}`)
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
}

test('plugins init: all three templates pass real standalone tsc --noEmit outside the monorepo (with and without @types)', { timeout: 120_000 }, async (t) => {
  const workDir = useTempDir(t, 'helmx-cli-tsc-')
  assertNoAncestorNodeModules(workDir)
  const env = makeCliEnv('http://127.0.0.1:1', path.join(workDir, 'data'))
  const pluginsParent = path.join(workDir, 'plugins')

  const templates = ['minimal', 'full', 'app'] as const
  const initResults = await Promise.all(
    templates.map(async (template) => {
      const res = await runCliCaptured(
        ['plugins', 'init', `tpl-${template}`, '--template', template, '--dir', pluginsParent, '--json'],
        env,
      )
      assert.equal(res.code, 0, `${template}: ${res.err}`)
      const body = JSON.parse(res.out) as { dir: string; files: string[] }
      assert.ok(body.files.includes('.helmx/types/'), `${template}: init should report .helmx/types/`)
      const tsconfig = JSON.parse(await fsp.readFile(path.join(body.dir, 'tsconfig.json'), 'utf8')) as {
        compilerOptions: { baseUrl?: string; paths?: Record<string, string[]> }
      }
      assert.equal(tsconfig.compilerOptions.baseUrl, '.')
      assert.deepEqual(tsconfig.compilerOptions.paths?.['@helmx/protocol'], ['./.helmx/types/protocol/index.d.ts'])
      assert.deepEqual(tsconfig.compilerOptions.paths?.['@helmx/protocol/browser'], ['./.helmx/types/protocol/browser.d.ts'])
      assert.deepEqual(tsconfig.compilerOptions.paths?.['@helmx/ui'], ['./.helmx/types/ui/index.d.ts'])
      assert.deepEqual(tsconfig.compilerOptions.paths?.['@helmx/plugin-client'], ['./.helmx/types/plugin-client/index.d.ts'])
      return { template, dir: body.dir }
    }),
  )
  const appDir = initResults.find((r) => r.template === 'app')!.dir
  const minimalDir = initResults.find((r) => r.template === 'minimal')!.dir
  const fullDir = initResults.find((r) => r.template === 'full')!.dir
  const [origIndex, origClient, minimalIndex, fullIndex, fullClient] = await Promise.all([
    fsp.readFile(path.join(appDir, 'index.ts'), 'utf8'),
    fsp.readFile(path.join(appDir, 'client', 'index.tsx'), 'utf8'),
    fsp.readFile(path.join(minimalDir, 'index.ts'), 'utf8'),
    fsp.readFile(path.join(fullDir, 'index.ts'), 'utf8'),
    fsp.readFile(path.join(fullDir, 'client', 'index.tsx'), 'utf8'),
  ])

  assert.ok(origClient.includes('layout="contained"'), 'app template should declare layout="contained" on Screen')
  const variantsRoot = path.join(workDir, 'variants')
  await fsp.mkdir(variantsRoot, { recursive: true })
  const coexistDir = path.join(variantsRoot, 'coexist-real-types')
  cpSync(appDir, coexistDir, { recursive: true })

  await fsp.writeFile(
    path.join(appDir, 'client', 'shim-aria-probe.tsx'),
    [
      "import type { PointerEvent, ReactNode } from 'react'",
      "import { Badge, Button, Card, CardGrid, Field, IconButton, Input, MonoId, SelectCard, Stack, StatusLight, Textarea } from '@helmx/ui'",
      'export function ShimAriaProbe(): ReactNode {',
      '  const handlePointer = (e: PointerEvent<HTMLDivElement>) => { void e.pointerId; void e.pointerType }',
      '  return (',
      '    <div role="dialog" aria-modal="true" data-probe="ok" onPointerDown={handlePointer} onPointerCancel={handlePointer} onLostPointerCapture={handlePointer}>',
      '      <CardGrid minWidth="sm" gap="md">',
      '        <Card title="Metrics" subtitle="Live" variant="subtle">',
      '          <Stack direction="horizontal" gap="sm" align="center">',
      '            <StatusLight tone="done" label="Connected" />',
      '            <Badge tone="ok" mono>v1</Badge>',
      '            <MonoId value="conn_01" />',
      '            <IconButton icon="x" label="Close" size="xs" />',
      '          </Stack>',
      '          <Field label="Threshold" hint="0-100">',
      '            <Input aria-autocomplete="list" aria-valuemin={0} aria-valuemax={100} aria-valuenow={42} />',
      '          </Field>',
      '          <Textarea rows={2} aria-multiline="true" />',
      '          <Button variant="primary" size="sm">Save</Button>',
      '        </Card>',
      '        <SelectCard title="Node A" onSelect={() => {}} />',
      '      </CardGrid>',
      '    </div>',
      '  )',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )

  const reactTypesReal = realpathSync.native(path.join(cliTestRepoRoot, 'packages/plugin-client/node_modules/@types/react'))
  const nodeTypesReal = realpathSync.native(path.join(cliTestRepoRoot, 'node_modules/@types/node'))
  await fsp.mkdir(path.join(coexistDir, 'node_modules', '@types'), { recursive: true })
  await fsp.symlink(reactTypesReal, path.join(coexistDir, 'node_modules', '@types', 'react'), 'junction')
  await fsp.symlink(nodeTypesReal, path.join(coexistDir, 'node_modules', '@types', 'node'), 'junction')
  await fsp.writeFile(
    path.join(coexistDir, 'client', 'extra.tsx'),
    [
      "import { useEffect, useRef, type ChangeEvent, type ReactNode } from 'react'",
      "import { Dialog, Select, Tabs, Tooltip } from '@helmx/ui'",
      "import { usePluginContext } from '@helmx/plugin-client'",
      'export function ExtraView(): ReactNode {',
      '  const ctx = usePluginContext()',
      '  const inputRef = useRef<HTMLInputElement>(null)',
      '  useEffect(() => { void ctx.fetchRoute("/ping"); inputRef.current?.focus() }, [ctx])',
      '  const handleChange = (e: ChangeEvent<HTMLInputElement>) => { void e.target.value }',
      '  return <Dialog open={false}><Tabs><Tooltip content="hi"><input ref={inputRef} onChange={handleChange} /></Tooltip></Tabs><Select value="a" options={[{ value: "a", label: "A" }]} onChange={() => {}} /></Dialog>',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  await fsp.writeFile(
    path.join(coexistDir, 'index.ts'),
    `import { createHash } from 'node:crypto'\n${origIndex}\nexport const digest = createHash('sha256').update('ok').digest('hex')\n`,
    'utf8',
  )

  // Run the heavy real `@types/react + @types/node` check in parallel with the in-process pure-shim
  // Program + incremental `oldProgram` variants (minimal, full, badBackend, badFrontend).
  const coexistPromise = runTscNoEmitAsync(path.join(coexistDir, 'tsconfig.json'), coexistDir)
  const appAndShimRes = runTscNoEmitInProcess(path.join(appDir, 'tsconfig.json'))
  const minimalRes = runTscNoEmitInProcess(path.join(appDir, 'tsconfig.json'), {
    oldProgram: appAndShimRes.program,
    fileOverrides: new Map([[path.join(appDir, 'index.ts'), minimalIndex]]),
  })
  const fullRes = runTscNoEmitInProcess(path.join(appDir, 'tsconfig.json'), {
    oldProgram: appAndShimRes.program,
    fileOverrides: new Map([
      [path.join(appDir, 'index.ts'), fullIndex],
      [path.join(appDir, 'client', 'index.tsx'), fullClient],
    ]),
  })
  const badBackend = runTscNoEmitInProcess(path.join(appDir, 'tsconfig.json'), {
    oldProgram: appAndShimRes.program,
    fileOverrides: new Map([[path.join(appDir, 'index.ts'), origIndex.replace("id: 'add_item',", 'id: 42,')]]),
  })
  const badFrontend = runTscNoEmitInProcess(path.join(appDir, 'tsconfig.json'), {
    oldProgram: appAndShimRes.program,
    fileOverrides: new Map([[path.join(appDir, 'client', 'index.tsx'), origClient.replace('layout="contained"', 'layout="invalid-layout"')]]),
  })
  const withRealTypes = await coexistPromise

  assert.equal(minimalRes.status, 0, `standalone tsc --noEmit failed for template minimal:\n${minimalRes.stdout}\n${minimalRes.stderr}`)
  assert.equal(fullRes.status, 0, `standalone tsc --noEmit failed for template full:\n${fullRes.stdout}\n${fullRes.stderr}`)
  assert.equal(
    appAndShimRes.status,
    0,
    `standalone pure-shim tsc --noEmit failed for template app + React 19 ARIA + SDK primitives:\n${appAndShimRes.stdout}\n${appAndShimRes.stderr}`,
  )
  assert.notEqual(badBackend.status, 0, 'invalid backend PluginActionSpec.id must fail tsc --noEmit')
  assert.notEqual(badFrontend.status, 0, 'invalid Screen layout prop must fail tsc --noEmit')
  assert.equal(
    withRealTypes.status,
    0,
    `tsc --noEmit with real @types/react + @types/node failed:\n${withRealTypes.stdout}\n${withRealTypes.stderr}`,
  )
})
