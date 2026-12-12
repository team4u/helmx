/**
 * External plugin doctor UI/CSS hygiene gate tests (Option A: runs inside the existing `'client'` check,
 * keeping `checks.map(c => c.id)` equal to `['manifest', 'backend', 'register', 'client']` and failing
 * with structured error code `plugin_client_ui_hygiene_failed` plus exact `file:line:rule` details).
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { createPluginBuildProvider } from '@helmx/plugin-build';
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node';
import { collectSourceCssFiles, collectSourceUiFiles } from '../../../scripts/lib/test-hygiene.mjs';
import { doctorPluginDir } from '../src/plugin-doctor.js';
import { scanPluginCssUiHygiene, scanPluginTsxUiHygiene } from '../src/plugin-ui-hygiene.js';
import { makeStubDoctorHost } from './helpers/management-host-stub.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

interface UiHygieneDetails {
  pluginId: string;
  violations: Array<{
    file: string;
    line: number;
    rule: string;
    message: string;
    location: string;
  }>;
}

function writeExternalClientPlugin(
  baseDir: string,
  id: string,
  files: { tsx: string; css?: string; extraFiles?: Record<string, string> },
): string {
  const dir = join(baseDir, id);
  mkdirSync(join(dir, 'client'), { recursive: true });
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({ id, name: `${id} Plugin`, version: '0.1.0', main: 'index.ts', clientRoot: './client' }, null, 2),
  );
  writeFileSync(
    join(dir, 'index.ts'),
    `export default {
  id: '${id}',
  name: '${id} Plugin',
  version: '0.1.0',
  clientRoot: './client',
  definePlugin(ctx: { ui: { screen: (spec: unknown) => void } }) {
    ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'MainScreen' } });
  },
};\n`,
  );
  writeFileSync(join(dir, 'client', 'index.tsx'), files.tsx);
  if (files.css !== undefined) {
    writeFileSync(join(dir, 'client', 'styles.css'), files.css);
  }
  for (const [rel, content] of Object.entries(files.extraFiles ?? {})) {
    const abs = join(dir, 'client', rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

test('doctorPluginDir: clean external plugin (SDK primitives, gated :hover, comments with Emoji, hyphenated classes, typography) passes 4-stage check', async (t) => {
  const baseDir = await makeTempDir('helmx-doctor-ui-clean-');
  t.onTestFinished(() => cleanupDir(baseDir));
  const buildProvider = createPluginBuildProvider();

  const pluginDir = writeExternalClientPlugin(baseDir, 'ext-ui-clean', {
    tsx: `// Comment with Emoji 🚀 and <select> and type="search" must not fail doctor
/* Block comment 🎉 <button className="btn"> */
import { Button, CopyButton, List, ListRow, Screen, ScreenToolbar, SearchBox, Select } from '@helmx/ui'
import './styles.css'

export function MainScreen() {
  const label = '127.0.0.1:3000 → 127.0.0.1:8080 • ⌘K — ✓ ✕ ×'
  return (
    <Screen
      title="Clean App"
      actions={<Button variant="primary" size="sm">Create</Button>}
      toolbar={
        <ScreenToolbar actions={<SearchBox variant="toolbar" size="sm" value="" onChange={() => {}} />}>
          <Select value="a" options={[{ value: 'a', label: 'A' }]} onChange={() => {}} />
        </ScreenToolbar>
      }
    >
      {/* JSX comment 🔥 <select> */}
      <p>Don't break on apostrophes or https://example.com URLs</p>
      <div className={label === 'input' ? 'domain-row' : 'other-row'}>
        <CopyButton className="btn btn-ghost btn-sm" text={label} />
        <button type="button" className="my-domain-slot-btn">Domain</button>
        <input
          // Never type="search"
          type={label === 'search' ? 'text' : 'password'}
          className="domain-search-input"
        />
      </div>
      <List label="Items">
        <ListRow title={label} interactive={false} />
      </List>
    </Screen>
  )
}
`,
    css: `/* Comment mentioning :hover is allowed */
.domain-row { padding: 8px; }
@media (hover: hover) {
  .domain-row:hover { background: var(--bg-subtle); }
}
@media (hover: none) {
  .domain-row:hover { background: transparent; }
}
`,
  });

  const report = await doctorPluginDir(pluginDir, { buildProvider, createDoctorHost: makeStubDoctorHost });
  assert.equal(report.ok, true, `expected clean plugin to pass doctor: ${JSON.stringify(report.checks)}`);
  assert.deepEqual(
    report.checks.map((c) => c.id),
    ['manifest', 'backend', 'register', 'client'],
  );
  assert.deepEqual(report.screens, ['main']);
});

test('doctorPluginDir: each UI/CSS hygiene violation fails the client check with plugin_client_ui_hygiene_failed and exact file:line:rule details', async (t) => {
  const baseDir = await makeTempDir('helmx-doctor-ui-fail-');
  t.onTestFinished(() => cleanupDir(baseDir));
  const buildProvider = createPluginBuildProvider();

  const cases: ReadonlyArray<{
    id: string;
    tsx: string;
    css?: string;
    expectedLocation: string;
    expectedRule: string;
  }> = [
    {
      id: 'ext-bad-select',
      tsx: `export function MainScreen() {
  return (
    <select value="a" onChange={() => {}}>
      <option value="a">A</option>
    </select>
  )
}
`,
      expectedLocation: 'client/index.tsx:3:no-native-select',
      expectedRule: 'no-native-select',
    },
    {
      id: 'ext-bad-search',
      tsx: `export function MainScreen() {
  return (
    <div>
      <input type="search" placeholder="Find" />
    </div>
  )
}
`,
      expectedLocation: 'client/index.tsx:4:no-search-input',
      expectedRule: 'no-search-input',
    },
    {
      id: 'ext-bad-search-expr',
      tsx: `export function MainScreen() {
  return (
    <div>
      <input type={'search'} />
    </div>
  )
}
`,
      expectedLocation: 'client/index.tsx:4:no-search-input',
      expectedRule: 'no-search-input',
    },
    {
      id: 'ext-bad-emoji-jsx',
      tsx: `export function MainScreen() {
  return (
    <div>
      <span>Deploy 🚀 now</span>
    </div>
  )
}
`,
      expectedLocation: 'client/index.tsx:4:no-ui-emoji',
      expectedRule: 'no-ui-emoji',
    },
    {
      id: 'ext-bad-emoji-string',
      tsx: `export function MainScreen() {
  const title = 'Status ✅ ok'
  return <div>{title}</div>
}
`,
      expectedLocation: 'client/index.tsx:2:no-ui-emoji',
      expectedRule: 'no-ui-emoji',
    },
    {
      id: 'ext-bad-handmade-trace-row',
      tsx: `export function MainScreen() {
  return (
    <div className="trace-entry">
      <button type="button" className="trace-row trace-row-left">
        <span className="trace-tool-name">Dispatch</span>
      </button>
    </div>
  )
}
`,
      expectedLocation: 'client/index.tsx:3:no-raw-control-class',
      expectedRule: 'no-raw-control-class',
    },
    {
      id: 'ext-bad-handmade-group-summary',
      tsx: `export function MainScreen() {
  return <button type="button" className="trace-group-summary trace-group-summary-multi">Steps</button>
}
`,
      expectedLocation: 'client/index.tsx:2:no-raw-control-class',
      expectedRule: 'no-raw-control-class',
    },
    {
      id: 'ext-bad-raw-btn',
      tsx: `export function MainScreen() {
  return (
    <button type="button" className="btn btn-primary btn-sm">
      Save
    </button>
  )
}
`,
      expectedLocation: 'client/index.tsx:3:no-raw-control-class',
      expectedRule: 'no-raw-control-class',
    },
    {
      id: 'ext-bad-raw-input',
      tsx: `export function MainScreen() {
  return (
    <input type="text" className="input input-sm" />
  )
}
`,
      expectedLocation: 'client/index.tsx:3:no-raw-control-class',
      expectedRule: 'no-raw-control-class',
    },
    {
      id: 'ext-bad-legacy-modal',
      tsx: `export function MainScreen() {
  return (
    <div className="modal-header custom-header">
      <span>Title</span>
    </div>
  )
}
`,
      expectedLocation: 'client/index.tsx:3:no-raw-control-class',
      expectedRule: 'no-raw-control-class',
    },
    {
      id: 'ext-bad-legacy-modal-shell',
      tsx: `export function MainScreen() {
  return (
    <div className="modal-backdrop">
      <div className="modal modal-confirm">
        <h2 className="modal-title">Title</h2>
        <div className="modal-body modal-fullscreen">Body</div>
      </div>
    </div>
  )
}
`,
      expectedLocation: 'client/index.tsx:3:no-raw-control-class',
      expectedRule: 'no-raw-control-class',
    },
    {
      id: 'ext-bad-legacy-card-kbd',
      tsx: `export function MainScreen() {
  return (
    <div className="section-flat">
      <div className="card">
        <kbd className="kbd-hint">Esc</kbd>
      </div>
    </div>
  )
}
`,
      expectedLocation: 'client/index.tsx:3:no-raw-control-class',
      expectedRule: 'no-raw-control-class',
    },
    {
      id: 'ext-bad-css-hover',
      tsx: `import './styles.css'
export function MainScreen() {
  return <div className="row">Row</div>
}
`,
      css: `.row { color: inherit; }
.row:hover {
  color: var(--accent);
}
`,
      expectedLocation: 'client/styles.css:2:hover-media-gate',
      expectedRule: 'hover-media-gate',
    },
    {
      id: 'ext-bad-css-focus-ring-erasure',
      tsx: `import './styles.css'
export function MainScreen() {
  return <button type="button" className="row-btn">Row</button>
}
`,
      css: `.row-btn:focus-visible {
  outline: none;
  box-shadow: none;
}
`,
      expectedLocation: 'client/styles.css:1:focus-ring-erasure',
      expectedRule: 'focus-ring-erasure',
    },
    {
      id: 'ext-bad-positive-tabindex',
      tsx: `export function MainScreen() {
  return (
    <div tabIndex={2}>Bad tab order</div>
  )
}
`,
      expectedLocation: 'client/index.tsx:3:no-positive-tabindex',
      expectedRule: 'no-positive-tabindex',
    },
    {
      id: 'ext-bad-nested-interactive',
      tsx: `import { Button, IconButton } from '@helmx/ui'
export function MainScreen() {
  return (
    <Button>
      <IconButton icon="x" label="Remove" />
    </Button>
  )
}
`,
      expectedLocation: 'client/index.tsx:5:no-nested-interactive',
      expectedRule: 'no-nested-interactive',
    },
    {
      id: 'ext-bad-unconditional-keydown-stop',
      tsx: `export function MainScreen() {
  return (
    <div onKeyDown={(e) => e.stopPropagation()}>
      Content
    </div>
  )
}
`,
      expectedLocation: 'client/index.tsx:3:no-unconditional-keydown-stop',
      expectedRule: 'no-unconditional-keydown-stop',
    },
    {
      id: 'ext-bad-raw-global-keydown',
      tsx: `import { useEffect } from 'react'
export function MainScreen() {
  useEffect(() => {
    const fn = () => {}
    window.addEventListener('keydown', fn)
    return () => window.removeEventListener('keydown', fn)
  }, [])
  return <div>View</div>
}
`,
      expectedLocation: 'client/index.tsx:5:no-raw-global-keydown-in-plugin',
      expectedRule: 'no-raw-global-keydown-in-plugin',
    },
  ];

  for (const tc of cases) {
    const dir = writeExternalClientPlugin(baseDir, tc.id, { tsx: tc.tsx, css: tc.css });
    const report = await doctorPluginDir(dir, { buildProvider, createDoctorHost: makeStubDoctorHost });
    assert.equal(report.ok, false, `${tc.id} must fail doctor`);
    assert.deepEqual(
      report.checks.map((c) => c.id),
      ['manifest', 'backend', 'register', 'client'],
      `${tc.id} must keep 4-stage check IDs`,
    );
    const clientCheck = report.checks.find((c) => c.id === 'client');
    assert.ok(clientCheck?.error, `${tc.id} must fail inside client check`);
    assert.equal(clientCheck.error.code, 'plugin_client_ui_hygiene_failed', `${tc.id} error code`);
    assert.ok(
      clientCheck.error.message.includes(tc.expectedLocation),
      `${tc.id} error message should include ${tc.expectedLocation}, got: ${clientCheck.error.message}`,
    );
    const details = clientCheck.error.details as UiHygieneDetails | undefined;
    assert.ok(details && Array.isArray(details.violations), `${tc.id} should attach structured violations`);
    assert.ok(
      details.violations.some((v) => v.location === tc.expectedLocation && v.rule === tc.expectedRule),
      `${tc.id} details missing ${tc.expectedLocation}: ${JSON.stringify(details.violations)}`,
    );
  }
});

test('plugin-ui-hygiene scanners: handle nested JSX props, JSX text apostrophes/URLs, template classes, and CSS OR/not media lists accurately', () => {
  const tsxViolations = scanPluginTsxUiHygiene(
    'client/nested.tsx',
    `import { Screen } from '@helmx/ui'
export function Nested({ active, prefix, variant }: { active: boolean; prefix: string; variant: string }) {
  return (
    <Screen
      title="Clean"
      actions={<button type="button" className={\`btn-\${variant}\`}>Go</button>}
    >
      <p>Don't trip on https://example.com — then catch 🔥</p>
      <button type="button" className={\`\${prefix}-btn\`}>Allowed prefix</button>
      <a href="#x" className={active ? 'btn-inline' : 'link'}>Inline</a>
    </Screen>
  )
}
`,
  );

  assert.deepEqual(
    tsxViolations.map((v) => ({ line: v.line, rule: v.rule })),
    [
      { line: 6, rule: 'no-raw-control-class' },
      { line: 8, rule: 'no-ui-emoji' },
      { line: 10, rule: 'no-raw-control-class' },
    ],
  );

  const cssViolations = scanPluginCssUiHygiene(
    'client/styles.css',
    `@media (max-width: 680px), (hover: hover) {
  .or-bad:hover { color: red; }
}
@media not all and (hover: hover) {
  .not-bad:hover { color: red; }
}
@media (hover: hover) and (pointer: fine), (hover: hover) and (min-width: 1200px) {
  .ok:hover { color: green; }
}
`,
  );
  assert.deepEqual(
    cssViolations.map((v) => ({ line: v.line, rule: v.rule })),
    [
      { line: 2, rule: 'hover-media-gate' },
      { line: 5, rule: 'hover-media-gate' },
    ],
  );
});

test('plugin-ui-hygiene TSX scanner enforces legacy container/modal/tab/kbd edge cases, empty files, and passes all repo UI files', () => {
  assert.deepEqual(scanPluginTsxUiHygiene('client/empty.tsx', ''), []);
  const edgeCorpus = `import { Card, Kbd, Tabs, TabsList, TabsTrigger } from '@helmx/ui'
export function EdgeCorpus({ active, variant, suffix }: { active: boolean; variant: string; suffix: string }) {
  return (
    <div className="section-flat">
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
      <Tabs value="a" variant="underline">
        <TabsList className="tabs-bar">
          <TabsTrigger value="a" className="tab-btn">Ok</TabsTrigger>
        </TabsList>
      </Tabs>
      <Kbd className="kbd-hint">K</Kbd>
    </div>
  )
}
`;

  const zeroDepEdge = scanPluginTsxUiHygiene('client/edge.tsx', edgeCorpus);
  assert.deepEqual(
    zeroDepEdge.map((v) => ({ line: v.line, rule: v.rule })),
    [4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21].map((line) => ({
      line,
      rule: 'no-raw-control-class',
    })),
  );

  const repoFiles = collectSourceUiFiles(repoRoot);
  assert.ok(repoFiles.length > 0, 'expected repo UI files');
  const violations: string[] = [];
  for (const rel of repoFiles) {
    const source = readFileSync(join(repoRoot, rel), 'utf8');
    const found = scanPluginTsxUiHygiene(rel, source);
    if (found.length > 0) violations.push(`${rel}: ${JSON.stringify(found)}`);
  }
  assert.deepEqual(violations, [], `repo UI files have hygiene violations:\n${violations.join('\n')}`);
});

test('plugin-ui-hygiene keyboard TSX & CSS scanners enforce edge corpus, empty files, and pass all repo CSS files', () => {
  assert.deepEqual(scanPluginCssUiHygiene('client/empty.css', ''), []);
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
  return (
    <Screen title="T" actions={<Button><a href="#nested">Bad</a></Button>}>
      <div tabIndex={1} onKeyDown={(e) => e.stopPropagation()} />
      <div tabIndex="2" onKeyDown={(e) => { e.stopPropagation() }} />
      <div tabIndex={active ? 3 : -1} onKeyDown={function (e) { e.preventDefault(); e.stopImmediatePropagation() }} />
      <div tabIndex={0} onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation() }} />
      <div tabIndex={-1} onKeyDown={(e) => { if (e.key === 'Escape') return; e.stopPropagation() }} />
      <div tabIndex={active ? 0 : -1} onKeyDown={(e) => { e.key === 'Enter' && e.stopPropagation() }} />
      <button type="button">
        <span><IconButton icon="x" label="Close" /></span>
      </button>
      <Button tooltip={<a href="#ok">Ok</a>}>Trigger</Button>
    </Screen>
  )
}
`;

  const zeroDepKb = scanPluginTsxUiHygiene('client/kb.tsx', kbCorpus);
  assert.deepEqual(
    zeroDepKb.map((v) => ({ line: v.line, rule: v.rule })),
    [
      { line: 3, rule: 'no-raw-global-keydown-in-plugin' },
      { line: 4, rule: 'no-raw-global-keydown-in-plugin' },
      { line: 5, rule: 'no-raw-global-keydown-in-plugin' },
      { line: 7, rule: 'no-raw-global-keydown-in-plugin' },
      { line: 13, rule: 'no-nested-interactive' },
      { line: 14, rule: 'no-positive-tabindex' },
      { line: 14, rule: 'no-unconditional-keydown-stop' },
      { line: 15, rule: 'no-positive-tabindex' },
      { line: 15, rule: 'no-unconditional-keydown-stop' },
      { line: 16, rule: 'no-positive-tabindex' },
      { line: 16, rule: 'no-unconditional-keydown-stop' },
      { line: 21, rule: 'no-nested-interactive' },
    ],
  );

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
`;
  const zeroDepCss = scanPluginCssUiHygiene('client/kb.css', cssCorpus);
  assert.deepEqual(
    zeroDepCss.map((v) => ({ line: v.line, rule: v.rule })),
    [
      { line: 1, rule: 'focus-ring-erasure' },
      { line: 2, rule: 'focus-ring-erasure' },
      { line: 10, rule: 'hover-media-gate' },
    ],
  );

  const repoCssFiles = collectSourceCssFiles(repoRoot);
  assert.ok(repoCssFiles.length > 0, 'expected repo CSS files');
  const cssViolations: string[] = [];
  for (const rel of repoCssFiles) {
    const css = readFileSync(join(repoRoot, rel), 'utf8');
    const found = scanPluginCssUiHygiene(rel, css);
    if (found.length > 0) cssViolations.push(`${rel}: ${JSON.stringify(found)}`);
  }
  assert.deepEqual(cssViolations, [], `repo CSS files have hygiene violations:\n${cssViolations.join('\n')}`);
});

test('plugin-ui-hygiene AST scanners: handle TS generics/assertions, escaped newlines in templates, helper chains, nested CSS, and reject malformed input explicitly', () => {
  const tsxViolations = scanPluginTsxUiHygiene(
    'client/ast-edges.tsx',
    `const id = <T,>(x: T) => x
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
  return (
    <div
      className={clsx('ok', active && ('btn' as string))}
      tabIndex={+2}
      onKeyDown={(e) => (e.preventDefault(), e.stopPropagation())}
    >
      <span
        className={['row', active ? 'input-sm' : 'ok'].filter(Boolean).join(' ')}
        tabIndex={1_000}
        onKeyDown={(e) => void e.stopPropagation()}
      />
      <p
        className={('card' satisfies string)!}
        tabIndex={\`4\`}
        onKeyDown={async (e) => { return e?.stopImmediatePropagation() }}
      />
      <div
        tabIndex={fallback ?? 5}
        onKeyDown={(e) => { switch (e.key) { case 'Enter': e.stopPropagation(); } }}
      />
      <div
        tabIndex={1.5}
        onKeyDown={(e) => (e.key === 'Enter' ? e.stopPropagation() : undefined)}
      />
      {id(cmp(1, 2) && re.test('x') && singleLineEscaped && multiLineTpl && unicodeEscape)}
    </div>
  )
}
`,
  );

  assert.deepEqual(
    tsxViolations.map((v) => ({ line: v.line, rule: v.rule })),
    [
      { line: 4, rule: 'no-ui-emoji' },
      { line: 6, rule: 'no-ui-emoji' },
      { line: 7, rule: 'no-ui-emoji' },
      { line: 12, rule: 'no-raw-global-keydown-in-plugin' },
      { line: 15, rule: 'no-raw-control-class' },
      { line: 16, rule: 'no-positive-tabindex' },
      { line: 17, rule: 'no-unconditional-keydown-stop' },
      { line: 20, rule: 'no-raw-control-class' },
      { line: 21, rule: 'no-positive-tabindex' },
      { line: 22, rule: 'no-unconditional-keydown-stop' },
      { line: 25, rule: 'no-raw-control-class' },
      { line: 26, rule: 'no-positive-tabindex' },
      { line: 27, rule: 'no-unconditional-keydown-stop' },
      { line: 30, rule: 'no-positive-tabindex' },
    ],
  );

  const cssViolations = scanPluginCssUiHygiene(
    'client/ast-edges.css',
    `.a /* :hover */ { color: red; }
.b /* c */ :hover { color: red; }
.z[data-x="a:focus-visible"] { outline: none; box-shadow: none; }
.card {
  &:hover { color: red; }
}
@media (hover: hover) {
  .card {
    &:hover { color: green; }
  }
}
`,
  );
  assert.deepEqual(
    cssViolations.map((v) => ({ line: v.line, rule: v.rule })),
    [
      { line: 2, rule: 'hover-media-gate' },
      { line: 5, rule: 'hover-media-gate' },
    ],
  );

  assert.throws(() => scanPluginTsxUiHygiene('client/broken.tsx', 'export function Broken() { return <div }'));
  assert.throws(() => scanPluginTsxUiHygiene('client/broken-dec.tsx', '@ class Broken {}'));
  assert.throws(() =>
    scanPluginTsxUiHygiene(
      'client/broken-param-dec.tsx',
      'const d = (..._args: unknown[]) => {}; export @d class M { constructor(@d id: string) {} }; export const V = () => <div }',
    ),
  );
  assert.throws(() =>
    scanPluginTsxUiHygiene(
      'client/redeclared-param-dec.tsx',
      'const d = (..._args: unknown[]) => {}; export @d class M { constructor(@d id: string) {} }; let a = 1; let a = 2;',
    ),
  );
  assert.throws(() => scanPluginCssUiHygiene('client/broken.css', '.broken { color: red;'));
});

test('doctorPluginDir: external plugin combining export @dec class, experimentalDecorators parameter decorator, and type-only export passes real esbuild compile + hygiene check', async (t) => {
  const baseDir = await makeTempDir('helmx-doctor-ui-exp-dec-');
  t.onTestFinished(() => cleanupDir(baseDir));
  const buildProvider = createPluginBuildProvider();

  const pluginDir = writeExternalClientPlugin(baseDir, 'ext-ui-exp-dec', {
    tsx: `const dec = (..._args: unknown[]) => {}

export type { ExternalOpaqueType }

export @dec class ScreenModel {
  constructor(@dec public readonly id: string) {}
  format(@dec label: string): string {
    return \`\${this.id}:\${label}\`
  }
}

export function MainScreen() {
  const model = new ScreenModel('main')
  return <div>{model.format('ready')}</div>
}
`,
    extraFiles: {
      'tsconfig.json': JSON.stringify({ compilerOptions: { experimentalDecorators: true } }, null, 2),
    },
  });

  const report = await doctorPluginDir(pluginDir, { buildProvider, createDoctorHost: makeStubDoctorHost });
  assert.equal(report.ok, true, `expected experimentalDecorators plugin to pass doctor: ${JSON.stringify(report.checks)}`);
  assert.deepEqual(
    report.checks.map((c) => c.id),
    ['manifest', 'backend', 'register', 'client'],
  );
});

test('plugin-ui-hygiene AST regressions: esbuild-compatible decorators, keydown VariableDeclaration init, and entity/escape source line mapping', () => {
  const decoratorSource = `const classDec: ClassDecorator = (target) => target
const memberDec = (..._args: unknown[]) => {}
@classDec
class CleanModel {
  @memberDec
  method() {
    return 'ok'
  }
  @memberDec
  accessor count = 0
}
export @classDec class ExportAfterDec {}
@classDec
export class ExportBeforeDec {}
export type { UnresolvedTypeOnlyExport }
export const CleanView = () => <div>{CleanModel.name}{ExportAfterDec.name}{ExportBeforeDec.name}</div>
`;
  assert.ok(
    transformSync(decoratorSource, { loader: 'tsx', target: 'es2022', jsx: 'automatic' }).code.length > 0,
    'esbuild TSX loader must accept the decorator and type-only export fixture',
  );
  assert.deepEqual(scanPluginTsxUiHygiene('client/decorators-clean.tsx', decoratorSource), []);

  const paramDecoratorViolationSource = `const d: ParameterDecorator = () => {}
export class BadParamModel {
  constructor(@d public readonly id: string) {}
  render() {
    return <select><option value={this.id}>{this.id}</option></select>
  }
}
`;
  assert.ok(
    transformSync(paramDecoratorViolationSource, {
      loader: 'tsx',
      target: 'es2022',
      jsx: 'automatic',
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    }).code.length > 0,
    'esbuild TSX loader with experimentalDecorators must accept parameter decorator fixture',
  );
  assert.deepEqual(
    scanPluginTsxUiHygiene('client/param-decorators-bad.tsx', paramDecoratorViolationSource).map((v) => ({
      line: v.line,
      rule: v.rule,
    })),
    [{ line: 5, rule: 'no-native-select' }],
  );

  const decoratedViolationSource = `const dec = (..._args: unknown[]) => {}
@dec
export class BadModel {
  @dec
  render() {
    return <select><option value="a">A</option></select>
  }
}
`;
  assert.deepEqual(
    scanPluginTsxUiHygiene('client/decorators-bad.tsx', decoratedViolationSource).map((v) => ({
      line: v.line,
      rule: v.rule,
    })),
    [{ line: 6, rule: 'no-native-select' }],
  );

  const keydownDeclSource = `export function KeydownDecl() {
  return (
    <div>
      <div onKeyDown={(e) => { const result = e.stopPropagation(); return result }} />
      <div onKeyDown={(e) => { const a = 1, b = e.stopImmediatePropagation(); return a || b }} />
      <div onKeyDown={(e) => { let r; r = e.stopPropagation(); return r }} />
      <div onKeyDown={(e) => { const nested = () => e.stopPropagation(); const fn = function () { e.stopPropagation() }; return nested && fn }} />
      <div onKeyDown={(e) => { const guarded = e.key === 'Enter' && e.stopPropagation(); return guarded }} />
      <div onKeyDown={(e) => { if (e.key === 'Escape') return; const afterGuard = e.stopPropagation(); return afterGuard }} />
    </div>
  )
}
`;
  assert.deepEqual(
    scanPluginTsxUiHygiene('client/keydown-decl.tsx', keydownDeclSource).map((v) => ({
      line: v.line,
      rule: v.rule,
    })),
    [
      { line: 4, rule: 'no-unconditional-keydown-stop' },
      { line: 5, rule: 'no-unconditional-keydown-stop' },
      { line: 6, rule: 'no-unconditional-keydown-stop' },
    ],
  );

  assert.deepEqual(
    scanPluginTsxUiHygiene('client/jsx-entity-single-line.tsx', 'export const View = () => <div>&#10;🚀</div>').map(
      (v) => ({ line: v.line, rule: v.rule }),
    ),
    [{ line: 1, rule: 'no-ui-emoji' }],
  );

  const entityAndEscapeLinesSource = `export function EntityAndEscapeLines() {
  const tplUnicode = \`line1
line2
line3 \\u{1F680}
line4\`
  const tplSurrogate = \`line1\\nstill-line1
line2 \\uD83D\\uDE80\`
  const strContinuation = "line1\\n\\
line2 \\u{1F680}"
  const strLeadingCont = "\\
\\u{1F680}"
  const rawTagged = String.raw\`line1\\uXYZ
line2 🔥\`
  return (
    <div title="&#10;🚀">
      <span>
        line1
        &#10;&#x1F680;
      </span>
      <p>&amp;amp;
🚀</p>
      {tplUnicode}{tplSurrogate}{strContinuation}{strLeadingCont}{rawTagged}
    </div>
  )
}
`;
  assert.deepEqual(
    scanPluginTsxUiHygiene('client/entity-escape-lines.tsx', entityAndEscapeLinesSource).map((v) => ({
      line: v.line,
      rule: v.rule,
    })),
    [
      { line: 4, rule: 'no-ui-emoji' },
      { line: 7, rule: 'no-ui-emoji' },
      { line: 9, rule: 'no-ui-emoji' },
      { line: 11, rule: 'no-ui-emoji' },
      { line: 13, rule: 'no-ui-emoji' },
      { line: 15, rule: 'no-ui-emoji' },
      { line: 18, rule: 'no-ui-emoji' },
      { line: 21, rule: 'no-ui-emoji' },
    ],
  );
});
