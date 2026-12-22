import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'
import { test } from 'vitest'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { useTempDir } from '@helmx/test-kit/node'
import { collectSourceCssFiles, collectSourceUiFiles } from '../../../scripts/lib/test-hygiene.mjs'
import { doctorPluginDir } from '../src/plugin-doctor.js'
import { scanPluginCssUiHygiene, scanPluginTsxUiHygiene } from '../src/plugin-ui-hygiene.js'
import { makeStubDoctorHost } from './helpers/management-host-stub.js'
import { writeFiles, writeJson } from './helpers/plugin-fixtures.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const rulesOf = (vs: ReadonlyArray<{ line: number; rule: string }>) => vs.map((v) => [v.line, v.rule] as const)
const FOUR_STAGES = ['manifest', 'backend', 'register', 'client']

interface UiHygieneDetails { pluginId: string; violations: Array<{ file: string; line: number; rule: string; message: string; location: string }> }

function writeExternalClientPlugin(baseDir: string, id: string, files: { tsx: string; css?: string; extraFiles?: Record<string, string> }): string {
  const dir = join(baseDir, id)
  writeJson(join(dir, 'plugin.json'), { id, name: `${id} Plugin`, version: '0.1.0', main: 'index.ts', clientRoot: './client' })
  writeFiles(dir, {
    'index.ts': `export default { id: '${id}', name: '${id} Plugin', version: '0.1.0', clientRoot: './client', definePlugin(ctx: { ui: { screen: (s: unknown) => void } }) { ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'MainScreen' } }) } }\n`,
    'client/index.tsx': files.tsx,
    ...(files.css !== undefined ? { 'client/styles.css': files.css } : {}),
  })
  if (files.extraFiles) writeFiles(join(dir, 'client'), files.extraFiles)
  return dir
}

test('doctorPluginDir: clean external plugin and experimentalDecorators plugin both pass 4-stage check', async (t) => {
  const baseDir = useTempDir(t, 'helmx-doctor-ui-clean-')
  const buildProvider = createPluginBuildProvider()
  const cleanDir = writeExternalClientPlugin(baseDir, 'ext-ui-clean', {
    tsx: `// Comment with Emoji 🚀 and <select> and type="search" must not fail doctor
/* Block comment 🎉 <button className="btn"> */
import { Button, CopyButton, List, ListRow, Screen, ScreenToolbar, SearchBox, Select } from '@helmx/ui'
import './styles.css'
export function MainScreen() {
  const label = '127.0.0.1:3000 → 127.0.0.1:8080 • ⌘K — ✓ ✕ ×'
  return (<Screen title="Clean App" actions={<Button variant="primary" size="sm">Create</Button>} toolbar={<ScreenToolbar actions={<SearchBox variant="toolbar" size="sm" value="" onChange={() => {}} />}><Select value="a" options={[{ value: 'a', label: 'A' }]} onChange={() => {}} /></ScreenToolbar>}>
    {/* JSX comment 🔥 <select> */}
    <p>Don't break on apostrophes or https://example.com URLs</p>
    <div className={label === 'input' ? 'domain-row' : 'other-row'}><CopyButton className="btn btn-ghost btn-sm" text={label} /><button type="button" className="my-domain-slot-btn">Domain</button><input /* Never type="search" */ type={label === 'search' ? 'text' : 'password'} className="domain-search-input" /></div>
    <List label="Items"><ListRow title={label} interactive={false} /></List>
  </Screen>)
}\n`,
    css: `/* Comment mentioning :hover is allowed */\n.domain-row { padding: 8px; }\n@media (hover: hover) { .domain-row:hover { background: var(--bg-subtle); } }\n@media (hover: none) { .domain-row:hover { background: transparent; } }\n`,
  })
  const cleanReport = await doctorPluginDir(cleanDir, { buildProvider, createDoctorHost: makeStubDoctorHost })
  assert.equal(cleanReport.ok, true, JSON.stringify(cleanReport.checks))
  assert.deepEqual(cleanReport.checks.map((c) => c.id), FOUR_STAGES)
  assert.deepEqual(cleanReport.screens, ['main'])

  const decDir = writeExternalClientPlugin(baseDir, 'ext-ui-exp-dec', {
    tsx: `const dec = (..._args: unknown[]) => {}\nexport type { ExternalOpaqueType }\nexport @dec class ScreenModel { constructor(@dec public readonly id: string) {} format(@dec label: string): string { return \`\${this.id}:\${label}\` } }\nexport function MainScreen() { return <div>{new ScreenModel('main').format('ready')}</div> }\n`,
    extraFiles: { 'tsconfig.json': JSON.stringify({ compilerOptions: { experimentalDecorators: true } }, null, 2) },
  })
  const decReport = await doctorPluginDir(decDir, { buildProvider, createDoctorHost: makeStubDoctorHost })
  assert.equal(decReport.ok, true, JSON.stringify(decReport.checks))
  assert.deepEqual(decReport.checks.map((c) => c.id), FOUR_STAGES)
})

test('doctor 验证工具详情模块的导出，即使插件沿用宿主时间线行', async (t) => {
  const baseDir = useTempDir(t, 'helmx-doctor-tool-detail-')
  const id = 'ext-tool-detail'
  const clientRoot = './client'
  writeJson(join(baseDir, 'plugin.json'), { id, name: id, version: '0.1.0', main: 'index.mjs', clientRoot })
  writeFiles(baseDir, {
    'index.mjs': `export default { id: '${id}', name: '${id}', clientRoot: '${clientRoot}',
      definePlugin(ctx) { ctx.ui.toolView({ id: 'task', toolNames: ['task'], detailClient: { module: 'detail.tsx', export: 'TaskDetail' } }) } }`,
    'client/detail.tsx': 'export function OtherDetail() { return <p>Task</p> }',
  })
  const opts = { buildProvider: createPluginBuildProvider(), createDoctorHost: makeStubDoctorHost }
  const bad = await doctorPluginDir(baseDir, opts)
  assert.equal(bad.checks.find((check) => check.id === 'client')?.error?.code, 'invalid_client_export')
  writeFiles(baseDir, { 'client/detail.tsx': 'export function TaskDetail() { return <p>Task</p> }' })
  const good = await doctorPluginDir(baseDir, opts)
  assert.equal(good.ok, true, JSON.stringify(good.checks))
})

test('doctorPluginDir: each UI/CSS hygiene violation fails client check with plugin_client_ui_hygiene_failed and exact file:line:rule', async (t) => {
  const baseDir = useTempDir(t, 'helmx-doctor-ui-fail-')
  const buildProvider = createPluginBuildProvider()
  const cases: ReadonlyArray<[id: string, tsx: string, loc: string, rule: string, css?: string]> = [
    ['ext-bad-select', 'export function MainScreen() {\n  return <select value="a" onChange={() => {}}><option value="a">A</option></select>\n}\n', 'client/index.tsx:2:no-native-select', 'no-native-select'],
    ['ext-bad-search', 'export function MainScreen() {\n  return <div><input type="search" placeholder="Find" /></div>\n}\n', 'client/index.tsx:2:no-search-input', 'no-search-input'],
    ['ext-bad-search-expr', "export function MainScreen() {\n  return <div><input type={'search'} /></div>\n}\n", 'client/index.tsx:2:no-search-input', 'no-search-input'],
    ['ext-bad-emoji-jsx', 'export function MainScreen() {\n  return <div><span>Deploy 🚀 now</span></div>\n}\n', 'client/index.tsx:2:no-ui-emoji', 'no-ui-emoji'],
    ['ext-bad-emoji-string', "export function MainScreen() {\n  const title = 'Status ✅ ok'\n  return <div>{title}</div>\n}\n", 'client/index.tsx:2:no-ui-emoji', 'no-ui-emoji'],
    ['ext-bad-handmade-trace-row', 'export function MainScreen() {\n  return <div className="trace-entry"><button type="button" className="trace-row trace-row-left"><span className="trace-tool-name">Dispatch</span></button></div>\n}\n', 'client/index.tsx:2:no-raw-control-class', 'no-raw-control-class'],
    ['ext-bad-handmade-group-summary', 'export function MainScreen() {\n  return <button type="button" className="trace-group-summary trace-group-summary-multi">Steps</button>\n}\n', 'client/index.tsx:2:no-raw-control-class', 'no-raw-control-class'],
    ['ext-bad-raw-btn', 'export function MainScreen() {\n  return <button type="button" className="btn btn-primary btn-sm">Save</button>\n}\n', 'client/index.tsx:2:no-raw-control-class', 'no-raw-control-class'],
    ['ext-bad-raw-input', 'export function MainScreen() {\n  return <input type="text" className="input input-sm" />\n}\n', 'client/index.tsx:2:no-raw-control-class', 'no-raw-control-class'],
    ['ext-bad-legacy-modal', 'export function MainScreen() {\n  return <div className="modal-header custom-header"><span>Title</span></div>\n}\n', 'client/index.tsx:2:no-raw-control-class', 'no-raw-control-class'],
    ['ext-bad-legacy-modal-shell', 'export function MainScreen() {\n  return <div className="modal-backdrop"><div className="modal modal-confirm"><h2 className="modal-title">Title</h2><div className="modal-body modal-fullscreen">Body</div></div></div>\n}\n', 'client/index.tsx:2:no-raw-control-class', 'no-raw-control-class'],
    ['ext-bad-legacy-card-kbd', 'export function MainScreen() {\n  return <div className="section-flat"><div className="card"><kbd className="kbd-hint">Esc</kbd></div></div>\n}\n', 'client/index.tsx:2:no-raw-control-class', 'no-raw-control-class'],
    ['ext-bad-css-hover', "import './styles.css'\nexport function MainScreen() { return <div className=\"row\">Row</div> }\n", 'client/styles.css:2:hover-media-gate', 'hover-media-gate', '.row { color: inherit; }\n.row:hover { color: var(--accent); }\n'],
    ['ext-bad-css-focus-ring-erasure', "import './styles.css'\nexport function MainScreen() { return <button type=\"button\" className=\"row-btn\">Row</button> }\n", 'client/styles.css:1:focus-ring-erasure', 'focus-ring-erasure', '.row-btn:focus-visible { outline: none; box-shadow: none; }\n'],
    ['ext-bad-positive-tabindex', 'export function MainScreen() {\n  return <div tabIndex={2}>Bad tab order</div>\n}\n', 'client/index.tsx:2:no-positive-tabindex', 'no-positive-tabindex'],
    ['ext-bad-nested-interactive', "import { Button, IconButton } from '@helmx/ui'\nexport function MainScreen() {\n  return <Button>\n    <IconButton icon=\"x\" label=\"Remove\" />\n  </Button>\n}\n", 'client/index.tsx:4:no-nested-interactive', 'no-nested-interactive'],
    ['ext-bad-unconditional-keydown-stop', 'export function MainScreen() {\n  return <div onKeyDown={(e) => e.stopPropagation()}>Content</div>\n}\n', 'client/index.tsx:2:no-unconditional-keydown-stop', 'no-unconditional-keydown-stop'],
    ['ext-bad-raw-global-keydown', "import { useEffect } from 'react'\nexport function MainScreen() {\n  useEffect(() => {\n    const fn = () => {}\n    window.addEventListener('keydown', fn)\n    return () => window.removeEventListener('keydown', fn)\n  }, [])\n  return <div>View</div>\n}\n", 'client/index.tsx:5:no-raw-global-keydown-in-plugin', 'no-raw-global-keydown-in-plugin'],
  ]
  for (const [id, tsx, loc, rule, css] of cases) {
    const report = await doctorPluginDir(writeExternalClientPlugin(baseDir, id, { tsx, css }), { buildProvider, createDoctorHost: makeStubDoctorHost })
    assert.equal(report.ok, false, id)
    assert.deepEqual(report.checks.map((c) => c.id), FOUR_STAGES, id)
    const err = report.checks.find((c) => c.id === 'client')?.error
    assert.equal(err?.code, 'plugin_client_ui_hygiene_failed', id)
    assert.ok(err?.message.includes(loc), `${id}: ${err?.message}`)
    const details = err?.details as UiHygieneDetails | undefined
    assert.ok(details?.violations.some((v) => v.location === loc && v.rule === rule), `${id}: ${JSON.stringify(details?.violations)}`)
  }
})

test('plugin-ui-hygiene scanners: nested JSX props, template classes, legacy edge corpus, and CSS OR/not media lists', () => {
  assert.deepEqual(scanPluginTsxUiHygiene('client/empty.tsx', ''), [])
  assert.deepEqual(scanPluginCssUiHygiene('client/empty.css', ''), [])
  assert.deepEqual(
    rulesOf(scanPluginTsxUiHygiene('client/nested.tsx', `import { Screen } from '@helmx/ui'
export function Nested({ active, prefix, variant }: { active: boolean; prefix: string; variant: string }) {
  return (<Screen title="Clean" actions={<button type="button" className={\`btn-\${variant}\`}>Go</button>}>
    <p>Don't trip on https://example.com — then catch 🔥</p>
    <button type="button" className={\`\${prefix}-btn\`}>Allowed prefix</button>
    <a href="#x" className={active ? 'btn-inline' : 'link'}>Inline</a>
  </Screen>)
}\n`)),
    [[3, 'no-raw-control-class'], [4, 'no-ui-emoji'], [6, 'no-raw-control-class']],
  )
  assert.deepEqual(
    rulesOf(scanPluginCssUiHygiene('client/styles.css', `@media (max-width: 680px), (hover: hover) {\n  .or-bad:hover { color: red; }\n}\n@media not all and (hover: hover) {\n  .not-bad:hover { color: red; }\n}\n@media (hover: hover) and (pointer: fine), (hover: hover) and (min-width: 1200px) {\n  .ok:hover { color: green; }\n}\n`)),
    [[2, 'hover-media-gate'], [5, 'hover-media-gate']],
  )
  const edgeCorpus = `import { Card, Kbd, Tabs, TabsList, TabsTrigger } from '@helmx/ui'
export function EdgeCorpus({ active, variant, suffix }: { active: boolean; variant: string; suffix: string }) {
  return (<div className="section-flat">
    <div className="form-grid" />
    <div className="kv-list trace-kv" />
    <div className="tabs-bar">
      <button type="button" className={\`tab-btn\${active ? ' tab-btn-active' : ''}\`}>Tab</button>
    </div>
    <div className="modal-header custom-header" />
    <div className="modal-footer" />
    <div className="modal-backdrop custom-backdrop" />
    <div className="modal modal-confirm" />
    <h2 className="modal-title">Title</h2>
    <div className="modal-body" />
    <div className="modal modal-fullscreen" />
    <div className="dropdown-panel" />
    <kbd className="kbd-hint">Esc</kbd>
    <div className="card" />
    <div className={\`card\${active ? ' is-selected' : ''}\`} />
    <div className={\`\${active ? 'card ' : ''}extra\`} />
    <div className="overview-card plan-draft-card form-grid-value section-flat-title mermaid-modal-header popover-kbd-hint" />
    <div className={\`overview-\${active ? 'card' : 'row'}\`} />
    <div className={\`\${active ? 'card' : 'row'}-item\`} />
    <div className={\`card-\${variant}\`} />
    <div className={\`card\${suffix}\`} />
    <Card className="card">SDK</Card>
    <Tabs value="a" variant="underline"><TabsList className="tabs-bar"><TabsTrigger value="a" className="tab-btn">Ok</TabsTrigger></TabsList></Tabs>
    <Kbd className="kbd-hint">K</Kbd>
  </div>)
}\n`
  assert.deepEqual(rulesOf(scanPluginTsxUiHygiene('client/edge.tsx', edgeCorpus)), [3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map((l) => [l, 'no-raw-control-class']))
})

test('plugin-ui-hygiene keyboard TSX & CSS scanners (focus-ring, hover, ellipsis-vertical-clip) and repo-wide UI/CSS scan', () => {
  const kbCorpus = `import { Button, IconButton, Screen } from '@helmx/ui'
export function KbCorpus({ active, el }: { active: boolean; el: HTMLElement | null }) {
  window.addEventListener('keydown', () => {})
  document.addEventListener('keyup', () => {})
  globalThis.document?.addEventListener(\`keydown\`, () => {})
  // helmx-hygiene-allow(no-raw-global-keydown-in-plugin):
  window.addEventListener('keydown', () => {})
  // helmx-hygiene-allow(no-raw-global-keydown-in-plugin): capture-phase macro recorder
  window.addEventListener('keydown', () => {}, true)
  el?.addEventListener('keydown', () => {})
  window.addEventListener('resize', () => {})
  return (<Screen title="T" actions={<Button><a href="#nested">Bad</a></Button>}>
    <div tabIndex={1} onKeyDown={(e) => e.stopPropagation()} />
    <div tabIndex="2" onKeyDown={(e) => { e.stopPropagation() }} />
    <div tabIndex={active ? 3 : -1} onKeyDown={function (e) { e.preventDefault(); e.stopImmediatePropagation() }} />
    <div tabIndex={0} onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation() }} />
    <div tabIndex={-1} onKeyDown={(e) => { if (e.key === 'Escape') return; e.stopPropagation() }} />
    <div tabIndex={active ? 0 : -1} onKeyDown={(e) => { e.key === 'Enter' && e.stopPropagation() }} />
    <button type="button"><span><IconButton icon="x" label="Close" /></span></button>
    <Button tooltip={<a href="#ok">Ok</a>}>Trigger</Button>
  </Screen>)
}\n`
  assert.deepEqual(rulesOf(scanPluginTsxUiHygiene('client/kb.tsx', kbCorpus)), [
    [3, 'no-raw-global-keydown-in-plugin'], [4, 'no-raw-global-keydown-in-plugin'], [5, 'no-raw-global-keydown-in-plugin'], [7, 'no-raw-global-keydown-in-plugin'],
    [12, 'no-nested-interactive'],
    [13, 'no-positive-tabindex'], [13, 'no-unconditional-keydown-stop'],
    [14, 'no-positive-tabindex'], [14, 'no-unconditional-keydown-stop'],
    [15, 'no-positive-tabindex'], [15, 'no-unconditional-keydown-stop'],
    [19, 'no-nested-interactive'],
  ])

  const cssCorpus = `.bad-a:focus-visible { outline: none; box-shadow: none; }
.bad-b:focus-visible { outline: 0; background: var(--bg-hover); box-shadow: none !important; }
.ok-shadow:focus-visible { outline: none; box-shadow: 0 0 0 1px var(--border-focus); }
.ok-border:focus-visible { outline: none; box-shadow: none; border-color: var(--border-focus); }
.ok-not:focus:not(:focus-visible) { outline: none; box-shadow: none; }
.row:has(.row-btn:focus-visible) { box-shadow: inset 0 0 0 1px var(--border-focus); }
.row-btn:focus-visible { outline: none; box-shadow: none; }
.resizer:focus-visible { outline: none; box-shadow: none; }
.resizer:focus-visible::after { opacity: 1; background: var(--accent); }
.ungated:hover { color: red; }
.ellipsis-hidden { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ellipsis-x-hidden { overflow-x: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ellipsis-y-hidden { overflow-x: clip; overflow-y: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ellipsis-no-minw { overflow-x: clip; text-overflow: ellipsis; white-space: nowrap; }
.ellipsis-tight-lh { overflow-x: clip; text-overflow: ellipsis; white-space: nowrap; min-width: 0; line-height: 1.2; }
.ellipsis-ok { overflow-x: clip; text-overflow: ellipsis; white-space: nowrap; min-width: 0; line-height: 1.35; }
.ellipsis-clamp-ok { overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; line-height: 1.3; }\n.ok-field:focus-visible { outline: none; box-shadow: none; background: var(--field-border-focus); }\n`
  assert.deepEqual(rulesOf(scanPluginCssUiHygiene('client/kb.css', cssCorpus)), [
    [1, 'focus-ring-erasure'], [2, 'focus-ring-erasure'], [10, 'hover-media-gate'],
    [11, 'ellipsis-vertical-clip'], [12, 'ellipsis-vertical-clip'], [13, 'ellipsis-vertical-clip'], [14, 'ellipsis-vertical-clip'], [15, 'ellipsis-vertical-clip'],
  ])

  for (const [label, files, scan] of [['UI', collectSourceUiFiles(repoRoot), scanPluginTsxUiHygiene], ['CSS', collectSourceCssFiles(repoRoot), scanPluginCssUiHygiene]] as const) {
    assert.ok(files.length > 0, `expected repo ${label} files`)
    const violations = files.flatMap((rel) => { const found = scan(rel, readFileSync(join(repoRoot, rel), 'utf8')); return found.length > 0 ? [`${rel}: ${JSON.stringify(found)}`] : [] })
    assert.deepEqual(violations, [], `repo ${label} hygiene violations:\n${violations.join('\n')}`)
  }
})

test('plugin-ui-hygiene AST edge cases, decorators, keydown declarations, entity/escape line mapping, and malformed input rejection', () => {
  assert.deepEqual(
    rulesOf(scanPluginTsxUiHygiene('client/ast-edges.tsx', `const id = <T,>(x: T) => x
const cmp = (a: number, b: number) => a < b && a / b / 2 > 0
const re = /<select>🚀/u
const singleLineEscaped = \`hello\\n🚀\`
const multiLineTpl = \`line1
line2 🔥\`
const unicodeEscape = 'ok \\u{1F680}'
export function AstEdges({ active, fallback, foo }: { active: boolean; fallback?: number; foo: { window: Window } }) {
  foo.window.addEventListener('keydown', () => {})
  /* helmx-hygiene-allow(no-raw-global-keydown-in-plugin): modal trap */
  window.addEventListener('keydown', () => {})
  globalThis?.window?.addEventListener?.(('keydown'), () => {})
  return (<div className={clsx('ok', active && ('btn' as string))} tabIndex={+2} onKeyDown={(e) => (e.preventDefault(), e.stopPropagation())}>
    <span className={['row', active ? 'input-sm' : 'ok'].filter(Boolean).join(' ')} tabIndex={1_000} onKeyDown={(e) => void e.stopPropagation()} />
    <p className={('card' satisfies string)!} tabIndex={\`4\`} onKeyDown={async (e) => { return e?.stopImmediatePropagation() }} />
    <div tabIndex={fallback ?? 5} onKeyDown={(e) => { switch (e.key) { case 'Enter': e.stopPropagation(); } }} />
    <div tabIndex={1.5} onKeyDown={(e) => (e.key === 'Enter' ? e.stopPropagation() : undefined)} />
    {id(cmp(1, 2) && re.test('x') && singleLineEscaped && multiLineTpl && unicodeEscape)}
  </div>)
}\n`)),
    [
      [4, 'no-ui-emoji'], [6, 'no-ui-emoji'], [7, 'no-ui-emoji'], [12, 'no-raw-global-keydown-in-plugin'],
      [13, 'no-positive-tabindex'], [13, 'no-raw-control-class'], [13, 'no-unconditional-keydown-stop'],
      [14, 'no-positive-tabindex'], [14, 'no-raw-control-class'], [14, 'no-unconditional-keydown-stop'],
      [15, 'no-positive-tabindex'], [15, 'no-raw-control-class'], [15, 'no-unconditional-keydown-stop'],
      [16, 'no-positive-tabindex'],
    ],
  )
  assert.deepEqual(
    rulesOf(scanPluginCssUiHygiene('client/ast-edges.css', `.a /* :hover */ { color: red; }\n.b /* c */ :hover { color: red; }\n.z[data-x="a:focus-visible"] { outline: none; box-shadow: none; }\n.card { &:hover { color: red; } }\n@media (hover: hover) { .card { &:hover { color: green; } } }\n`)),
    [[2, 'hover-media-gate'], [4, 'hover-media-gate']],
  )
  for (const [file, src] of [
    ['client/broken.tsx', 'export function Broken() { return <div }'],
    ['client/broken-dec.tsx', '@ class Broken {}'],
    ['client/broken-param-dec.tsx', 'const d = (..._args: unknown[]) => {}; export @d class M { constructor(@d id: string) {} }; export const V = () => <div }'],
    ['client/redeclared-param-dec.tsx', 'const d = (..._args: unknown[]) => {}; export @d class M { constructor(@d id: string) {} }; let a = 1; let a = 2;'],
  ] as const) assert.throws(() => scanPluginTsxUiHygiene(file, src), file)
  assert.throws(() => scanPluginCssUiHygiene('client/broken.css', '.broken { color: red;'))

  const decClean = `const classDec: ClassDecorator = (t) => t\nconst memberDec = (..._args: unknown[]) => {}\n@classDec class CleanModel { @memberDec method() { return 'ok' } @memberDec accessor count = 0 }\nexport @classDec class ExportAfterDec {}\n@classDec export class ExportBeforeDec {}\nexport type { UnresolvedTypeOnlyExport }\nexport const CleanView = () => <div>{CleanModel.name}{ExportAfterDec.name}{ExportBeforeDec.name}</div>\n`
  assert.ok(transformSync(decClean, { loader: 'tsx', target: 'es2022', jsx: 'automatic' }).code.length > 0)
  assert.deepEqual(scanPluginTsxUiHygiene('client/decorators-clean.tsx', decClean), [])

  const paramDecBad = `const d: ParameterDecorator = () => {}\nexport class BadParamModel {\n  constructor(@d public readonly id: string) {}\n  render() { return <select><option value={this.id}>{this.id}</option></select> }\n}\n`
  assert.ok(transformSync(paramDecBad, { loader: 'tsx', target: 'es2022', jsx: 'automatic', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } } }).code.length > 0)
  assert.deepEqual(rulesOf(scanPluginTsxUiHygiene('client/param-decorators-bad.tsx', paramDecBad)), [[4, 'no-native-select']])
  assert.deepEqual(rulesOf(scanPluginTsxUiHygiene('client/decorators-bad.tsx', 'const dec = (..._args: unknown[]) => {}\n@dec export class BadModel { @dec render() { return <select><option value="a">A</option></select> } }\n')), [[2, 'no-native-select']])

  const keydownDecl = `export function KeydownDecl() {\n  return (<div>\n    <div onKeyDown={(e) => { const result = e.stopPropagation(); return result }} />\n    <div onKeyDown={(e) => { const a = 1, b = e.stopImmediatePropagation(); return a || b }} />\n    <div onKeyDown={(e) => { let r; r = e.stopPropagation(); return r }} />\n    <div onKeyDown={(e) => { const nested = () => e.stopPropagation(); const fn = function () { e.stopPropagation() }; return nested && fn }} />\n    <div onKeyDown={(e) => { const guarded = e.key === 'Enter' && e.stopPropagation(); return guarded }} />\n    <div onKeyDown={(e) => { if (e.key === 'Escape') return; const afterGuard = e.stopPropagation(); return afterGuard }} />\n  </div>)\n}\n`
  assert.deepEqual(rulesOf(scanPluginTsxUiHygiene('client/keydown-decl.tsx', keydownDecl)), [3, 4, 5].map((l) => [l, 'no-unconditional-keydown-stop']))
  assert.deepEqual(rulesOf(scanPluginTsxUiHygiene('client/jsx-entity-single-line.tsx', 'export const View = () => <div>&#10;🚀</div>')), [[1, 'no-ui-emoji']])
  const entityEscapeLines = `export function EntityAndEscapeLines() {\n  const tplUnicode = \`line1\nline2\nline3 \\u{1F680}\nline4\`\n  const tplSurrogate = \`line1\\nstill-line1\nline2 \\uD83D\\uDE80\`\n  const strContinuation = "line1\\n\\\nline2 \\u{1F680}"\n  const strLeadingCont = "\\\n\\u{1F680}"\n  const rawTagged = String.raw\`line1\\uXYZ\nline2 🔥\`\n  return (<div title="&#10;🚀">\n    <span>\n      line1\n      &#10;&#x1F680;\n    </span>\n    <p>&amp;amp;\n🚀</p>\n    {tplUnicode}{tplSurrogate}{strContinuation}{strLeadingCont}{rawTagged}\n  </div>)\n}\n`
  assert.deepEqual(rulesOf(scanPluginTsxUiHygiene('client/entity-escape-lines.tsx', entityEscapeLines)), [4, 7, 9, 11, 13, 14, 17, 20].map((l) => [l, 'no-ui-emoji']))
})
