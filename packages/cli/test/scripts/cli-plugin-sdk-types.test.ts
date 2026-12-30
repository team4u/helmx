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
    const manifest = JSON.parse(await fsp.readFile(path.join(body.dir, 'plugin.json'), 'utf8'))
    assert.deepEqual(manifest.sdk, { min: 1, max: 1 })
    const tsconfig = JSON.parse(await fsp.readFile(path.join(body.dir, 'tsconfig.json'), 'utf8')) as { compilerOptions: { baseUrl?: string; paths?: Record<string, string[]> } }
    assert.equal(tsconfig.compilerOptions.baseUrl, '.')
    for (const [k, v] of Object.entries(EXPECTED_PATHS)) assert.deepEqual(tsconfig.compilerOptions.paths?.[k], v)
    return [template, body.dir] as const
  }))) as Record<(typeof templates)[number], string>

  const origIndex = await fsp.readFile(path.join(dirs.app, 'index.ts'), 'utf8')

  await fsp.writeFile(path.join(dirs.app, 'client/modal-probe.tsx'), `
import { Button, ConfirmDialog, EditorActions, ModalDialog, ScreenSection, type ModalDialogProps } from '@helmx/ui'
export const section = <ScreenSection title="Folders" count={0} actions={<Button icon="plus">Add</Button>} />
export const archived = <EditorActions sticky leading={<Button>Restore</Button>} />
export const confirm = <ConfirmDialog open title="Delete folder?" confirmDisabled onOpenChange={() => {}} onConfirm={() => {}} />
import type { EditorSectionProps, ModelProviderDetailSlotProps, ProfileDetailSlotProps } from '@helmx/protocol/browser'
export function register(section: EditorSectionProps | ModelProviderDetailSlotProps | ProfileDetailSlotProps) {
  return section.registerEditSection?.('dirty')
}
const props: ModalDialogProps = { open: true, title: 'Dialog', dirty: true, closeDisabled: false, onClose() {}, children: 'Content', footer: <EditorActions onSave={() => {}} /> }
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
import { PLUGIN_SDK_VERSION, type PluginSdkRange, type PluginDefinition } from '@helmx/protocol'
export const baseline: 1 = PLUGIN_SDK_VERSION
export const supported: PluginSdkRange = { min: baseline, max: baseline }
import type { Screen } from '@helmx/ui'
// @ts-expect-error Screen layouts must stay constrained in offline clients.
const badLayout: Parameters<typeof Screen>[0]['layout'] = 'invalid-layout'
export const plugin: PluginDefinition = { id: 'test', name: 'test', version: '1', definePlugin(ctx) {
  ctx.doc('entries', { names: ['one'] }, { public: true, project: value => ({ names: value.names.slice(0, 1) }) })
  ctx.action({
    id: 'entry', description: 'Read an entry', inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
    resource: { kind: 'entry', tick: 'read', resolve: () => [{ provider: ctx.pluginId, kind: 'entry', id: 'one' }] },
    async handler(_, { conversationId }) {
      const original = ctx.host.captureDelegation()
      const recheck = conversationId && ctx.host.guardConversationAccess(conversationId, 'read', original)
      const names: string[] = await ctx.host.withDelegation(original, async () => ['one'])
      if (recheck) recheck()
      return { names }
    },
  })
  ctx.action({
    // @ts-expect-error Action identifiers must be strings.
    id: 42,
    description: 'test', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({}),
  })
} }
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

  // All templates use the same offline SDK. Check their distinct entry points in one program.
  const config = path.join(dirs.app, 'tsconfig.json')
  const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => assert.fail(String(d.messageText)),
  })!
  const program = ts.createProgram([
    ...parsed.fileNames, path.join(dirs.minimal, 'index.ts'), path.join(dirs.full, 'index.ts'), path.join(dirs.full, 'client/index.tsx'),
  ], parsed.options)
  const probe = program.getSourceFile(path.join(dirs.app, 'client/host-event-probe.ts'))
  assert.ok(probe)
  const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(program), ...program.getDeclarationDiagnostics(probe)]
  assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
    getCurrentDirectory: () => workDir, getCanonicalFileName: name => name, getNewLine: () => '\n',
  }))
  const real = await runChildAsync(process.execPath, [tscCliScript, '--noEmit', '-p', 'tsconfig.json'], { cwd: coexistDir, timeoutMs: 50_000 })
  assert.equal(real.status, 0, real.stdout + real.stderr)
})
