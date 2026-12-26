/** Standalone `tsc --noEmit` verification for `helmx plugins init` templates outside the monorepo. */
import assert from 'node:assert/strict'
import { cpSync, existsSync, realpathSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import * as ts from 'typescript'
import { test } from 'vitest'
import { makeCliEnv, runCliCaptured, useTempDir } from '../helpers/cli-harness.js'
import { repoRoot, runChildAsync } from './helpers.js'

const tscCliScript = createRequire(import.meta.url).resolve('typescript/bin/tsc')
const sharedLibSourceFiles = new Map<string, ts.SourceFile>()

function runTscNoEmitInProcess(
  tsconfigPath: string,
  opts?: { oldProgram?: ts.Program; fileOverrides?: ReadonlyMap<string, string> },
): { status: number; stdout: string; stderr: string; program?: ts.Program } {
  const cfg = ts.readConfigFile(tsconfigPath, ts.sys.readFile)
  if (cfg.error) return { status: 1, stdout: '', stderr: ts.flattenDiagnosticMessageText(cfg.error.messageText, '\n') }
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, path.dirname(tsconfigPath))
  const options: ts.CompilerOptions = { ...parsed.options, noEmit: true }
  const host = ts.createCompilerHost(options)
  const orig = host.getSourceFile.bind(host)
  const overrides = opts?.fileOverrides ? new Map(Array.from(opts.fileOverrides, ([k, v]) => [path.resolve(k), v])) : undefined
  host.getSourceFile = (fileName, lang, ...rest) => {
    const over = overrides?.get(path.resolve(fileName))
    if (over !== undefined) return ts.createSourceFile(fileName, over, lang)
    if (fileName.includes('/typescript/lib/lib.') || fileName.includes('\\typescript\\lib\\lib.')) {
      const key = `${fileName}:${typeof lang === 'object' && lang !== null ? JSON.stringify(lang) : String(lang)}`
      const hit = sharedLibSourceFiles.get(key)
      if (hit !== undefined) return hit
      const sf = orig(fileName, lang, ...rest)
      if (sf !== undefined) sharedLibSourceFiles.set(key, sf)
      return sf
    }
    return orig(fileName, lang, ...rest)
  }
  const program = ts.createProgram(parsed.fileNames, options, host, opts?.oldProgram)
  const diags = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)]
  if (diags.length === 0) return { status: 0, stdout: '', stderr: '', program }
  const formatted = diags.map((d) => {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n')
    if (d.file && typeof d.start === 'number') {
      const { line, character } = d.file.getLineAndCharacterOfPosition(d.start)
      return `${d.file.fileName}(${line + 1},${character + 1}): error TS${d.code}: ${msg}`
    }
    return `error TS${d.code}: ${msg}`
  }).join('\n')
  return { status: 1, stdout: formatted, stderr: '', program }
}

const SHIM_ARIA_PROBE = `import type { PointerEvent, ReactNode } from 'react'
import { Badge, Button, Card, CardGrid, Field, IconButton, Input, MonoId, SelectCard, Stack, StatusLight, Textarea } from '@helmx/ui'
export function ShimAriaProbe(): ReactNode {
  const handlePointer = (e: PointerEvent<HTMLDivElement>) => { void e.pointerId; void e.pointerType }
  return (
    <div role="dialog" aria-modal="true" data-probe="ok" onPointerDown={handlePointer} onPointerCancel={handlePointer} onLostPointerCapture={handlePointer}>
      <CardGrid minWidth="sm" gap="md">
        <Card title="Metrics" subtitle="Live" variant="subtle">
          <Stack direction="horizontal" gap="sm" align="center"><StatusLight tone="done" label="Connected" /><Badge tone="ok" mono>v1</Badge><MonoId value="conn_01" /><IconButton icon="x" label="Close" size="xs" /></Stack>
          <Field label="Threshold" hint="0-100"><Input aria-autocomplete="list" aria-valuemin={0} aria-valuemax={100} aria-valuenow={42} /></Field>
          <Textarea rows={2} aria-multiline="true" /><Button variant="primary" size="sm">Save</Button>
        </Card>
        <SelectCard title="Node A" onSelect={() => {}} />
      </CardGrid>
    </div>
  )
}
`

const COEXIST_EXTRA_VIEW = `import { useEffect, useRef, type ChangeEvent, type ReactNode } from 'react'
import { Dialog, Select, Tabs, Tooltip } from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'
export function ExtraView(): ReactNode {
  const ctx = usePluginContext()
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => { void ctx.fetchRoute("/ping"); inputRef.current?.focus() }, [ctx])
  const handleChange = (e: ChangeEvent<HTMLInputElement>) => { void e.target.value }
  return <Dialog open={false}><Tabs><Tooltip content="hi"><input ref={inputRef} onChange={handleChange} /></Tooltip></Tabs><Select value="a" options={[{ value: "a", label: "A" }]} onChange={() => {}} /></Dialog>
}
`

const EXPECTED_PATHS: Record<string, string[]> = {
  '@helmx/protocol': ['./.helmx/types/protocol/index.d.ts'], '@helmx/protocol/browser': ['./.helmx/types/protocol/browser.d.ts'],
  '@helmx/ui': ['./.helmx/types/ui/index.d.ts'], '@helmx/plugin-client': ['./.helmx/types/plugin-client/index.d.ts'],
}

test('plugins init: all three templates pass real standalone tsc --noEmit outside the monorepo (with and without @types)', { timeout: 120_000 }, async (t) => {
  const workDir = useTempDir(t, 'helmx-cli-tsc-')
  for (let cur = path.resolve(workDir); ; ) {
    assert.equal(existsSync(path.join(cur, 'node_modules')), false, `ancestor node_modules at ${cur}`)
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }

  const env = makeCliEnv('http://127.0.0.1:1', path.join(workDir, 'data'))
  const pluginsParent = path.join(workDir, 'plugins')
  const templates = ['minimal', 'full', 'app'] as const
  const dirs = Object.fromEntries(await Promise.all(templates.map(async (template) => {
    const res = await runCliCaptured(['plugins', 'init', `tpl-${template}`, '--template', template, '--dir', pluginsParent, '--json'], env)
    assert.equal(res.code, 0, `${template}: ${res.err}`)
    const body = JSON.parse(res.out) as { dir: string; files: string[] }
    assert.ok(body.files.includes('.helmx/types/'))
    const tsconfig = JSON.parse(await fsp.readFile(path.join(body.dir, 'tsconfig.json'), 'utf8')) as { compilerOptions: { baseUrl?: string; paths?: Record<string, string[]> } }
    assert.equal(tsconfig.compilerOptions.baseUrl, '.')
    for (const [k, v] of Object.entries(EXPECTED_PATHS)) assert.deepEqual(tsconfig.compilerOptions.paths?.[k], v)
    return [template, body.dir] as const
  }))) as Record<(typeof templates)[number], string>

  const [origIndex, origClient, minimalIndex, fullIndex, fullClient] = await Promise.all([
    fsp.readFile(path.join(dirs.app, 'index.ts'), 'utf8'), fsp.readFile(path.join(dirs.app, 'client/index.tsx'), 'utf8'),
    fsp.readFile(path.join(dirs.minimal, 'index.ts'), 'utf8'), fsp.readFile(path.join(dirs.full, 'index.ts'), 'utf8'),
    fsp.readFile(path.join(dirs.full, 'client/index.tsx'), 'utf8'),
  ])
  assert.ok(origClient.includes('layout="contained"'))

  await fsp.writeFile(path.join(dirs.app, 'client/modal-probe.tsx'), `
import { ModalDialog, type ModalDialogProps } from '@helmx/ui'
const props: ModalDialogProps = { open: true, title: 'Dialog', onClose() {}, children: 'Content' }
export const modal = <ModalDialog {...props} onOpenAutoFocus={event => event.preventDefault()}
  onCloseAutoFocus={event => event.preventDefault()} onEscapeKeyDown={event => event.key} />
// @ts-expect-error The keyboard callback must keep its event type in the offline SDK.
export const invalid = <ModalDialog {...props} onEscapeKeyDown={(event: string) => event} />
`, 'utf8')
  const coexistDir = path.join(workDir, 'variants', 'coexist-real-types')
  cpSync(dirs.app, coexistDir, { recursive: true })
  await fsp.writeFile(path.join(dirs.app, 'client/shim-aria-probe.tsx'), SHIM_ARIA_PROBE, 'utf8')
  await fsp.writeFile(path.join(dirs.app, 'client/host-event-probe.ts'), `
import { CORE_HTTP_ROUTES, type HostEventMap } from '@helmx/protocol/browser'
export const list = CORE_HTTP_ROUTES['asks.list']
export const copy = { ...CORE_HTTP_ROUTES['auth.status'] }
export function route() { return CORE_HTTP_ROUTES['conversations.send'] }
const data: Record<string, unknown> = list
export function deletedId(event: HostEventMap['conversation.deleted']): number {
  // @ts-expect-error The offline SDK must preserve the inferred number type.
  const invalid: string = event.conversationId
  return event.conversationId
}
`, 'utf8')
  await fsp.mkdir(path.join(coexistDir, 'node_modules/@types'), { recursive: true })
  await fsp.symlink(realpathSync.native(path.join(repoRoot, 'packages/plugin-client/node_modules/@types/react')), path.join(coexistDir, 'node_modules/@types/react'), 'junction')
  await fsp.symlink(realpathSync.native(path.join(repoRoot, 'node_modules/@types/node')), path.join(coexistDir, 'node_modules/@types/node'), 'junction')
  await fsp.writeFile(path.join(coexistDir, 'client/extra.tsx'), COEXIST_EXTRA_VIEW, 'utf8')
  await fsp.writeFile(path.join(coexistDir, 'index.ts'), `import { createHash } from 'node:crypto'\n${origIndex}\nexport const digest = createHash('sha256').update('ok').digest('hex')\n`, 'utf8')

  const appTsconfig = path.join(dirs.app, 'tsconfig.json')
  const coexistPromise = runChildAsync(process.execPath, [tscCliScript, '--noEmit', '-p', path.join(coexistDir, 'tsconfig.json')], { cwd: coexistDir, timeoutMs: 50_000 })
  const appAndShimRes = runTscNoEmitInProcess(appTsconfig)
  const probe = appAndShimRes.program?.getSourceFile(path.join(dirs.app, 'client/host-event-probe.ts'))
  assert.ok(probe)
  assert.deepEqual(appAndShimRes.program!.getDeclarationDiagnostics(probe).map(d => d.messageText), [])
  const checkVariant = (overrides: [string, string][]) => runTscNoEmitInProcess(appTsconfig, { oldProgram: appAndShimRes.program, fileOverrides: new Map(overrides) })

  const minimalRes = checkVariant([[path.join(dirs.app, 'index.ts'), minimalIndex]])
  const fullRes = checkVariant([[path.join(dirs.app, 'index.ts'), fullIndex], [path.join(dirs.app, 'client/index.tsx'), fullClient]])
  const badBackend = checkVariant([[path.join(dirs.app, 'index.ts'), origIndex.replace("id: 'add_item',", 'id: 42,')]])
  const badFrontend = checkVariant([[path.join(dirs.app, 'client/index.tsx'), origClient.replace('layout="contained"', 'layout="invalid-layout"')]])
  const withRealTypes = await coexistPromise

  for (const [label, r] of [['minimal', minimalRes], ['full', fullRes], ['app + React 19 ARIA + SDK', appAndShimRes], ['real @types/react + @types/node', withRealTypes]] as const) {
    assert.equal(r.status, 0, `tsc --noEmit failed (${label}):\n${r.stdout}\n${r.stderr}`)
  }
  assert.notEqual(badBackend.status, 0)
  assert.notEqual(badFrontend.status, 0)
})
