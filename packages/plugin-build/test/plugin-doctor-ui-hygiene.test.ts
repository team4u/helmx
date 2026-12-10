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
import * as ts from 'typescript';
import { createPluginBuildProvider } from '@helmx/plugin-build';
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node';
import { collectSourceCssFiles, findFocusRingErasureRules, findUngatedHoverRules } from '../../../scripts/lib/css-hygiene.mjs';
import { analyzeUiSource, collectSourceUiFiles } from '../../../scripts/lib/ui-hygiene.mjs';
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

test('plugin-ui-hygiene TSX scanner matches AST ui-hygiene.mjs across legacy container/modal/tab/kbd edge cases and all repo UI files', () => {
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
  const astEdge = analyzeUiSource(ts, 'client/edge.tsx', edgeCorpus).violations;
  assert.deepEqual(zeroDepEdge, astEdge, 'zero-dep scanner must match AST scanner exactly on legacy edge corpus');
  assert.equal(zeroDepEdge.length, 17, `expected 17 intrinsic legacy violations, got ${zeroDepEdge.length}`);

  const repoFiles = collectSourceUiFiles(repoRoot);
  assert.ok(repoFiles.length > 0, 'expected repo UI files for cross-validation');
  const mismatches: string[] = [];
  for (const rel of repoFiles) {
    const source = readFileSync(join(repoRoot, rel), 'utf8');
    const astViolations = analyzeUiSource(ts, rel, source).violations;
    const zeroDepViolations = scanPluginTsxUiHygiene(rel, source);
    if (JSON.stringify(zeroDepViolations) !== JSON.stringify(astViolations)) {
      mismatches.push(`${rel}\n  AST: ${JSON.stringify(astViolations)}\n  ZeroDep: ${JSON.stringify(zeroDepViolations)}`);
    }
  }
  assert.deepEqual(mismatches, [], `zero-dep scanner drifted from AST scanner:\n${mismatches.join('\n')}`);
});

test('plugin-ui-hygiene keyboard TSX & CSS scanners match in-repo AST/CSS scanners 1:1 across edge corpus and all repo CSS files', () => {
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
  const astKb = analyzeUiSource(ts, 'client/kb.tsx', kbCorpus).violations;
  assert.deepEqual(zeroDepKb, astKb, 'zero-dep TSX scanner must match AST scanner on keyboard edge corpus');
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
  const expectedCss = [
    ...findUngatedHoverRules(cssCorpus).map((v) => ({ line: v.line, rule: 'hover-media-gate' })),
    ...findFocusRingErasureRules(cssCorpus).map((v) => ({ line: v.line, rule: 'focus-ring-erasure' })),
  ].sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  assert.deepEqual(
    zeroDepCss.map((v) => ({ line: v.line, rule: v.rule })),
    expectedCss,
  );
  assert.deepEqual(expectedCss, [
    { line: 1, rule: 'focus-ring-erasure' },
    { line: 2, rule: 'focus-ring-erasure' },
    { line: 10, rule: 'hover-media-gate' },
  ]);

  const repoCssFiles = collectSourceCssFiles(repoRoot);
  assert.ok(repoCssFiles.length > 0, 'expected repo CSS files for cross-validation');
  const cssMismatches: string[] = [];
  for (const rel of repoCssFiles) {
    const css = readFileSync(join(repoRoot, rel), 'utf8');
    const zeroDep = scanPluginCssUiHygiene(rel, css).map((v) => ({ line: v.line, rule: v.rule }));
    const repoScan = [
      ...findUngatedHoverRules(css).map((v) => ({ line: v.line, rule: 'hover-media-gate' })),
      ...findFocusRingErasureRules(css).map((v) => ({ line: v.line, rule: 'focus-ring-erasure' })),
    ].sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
    if (JSON.stringify(zeroDep) !== JSON.stringify(repoScan)) {
      cssMismatches.push(`${rel}\n  repo: ${JSON.stringify(repoScan)}\n  zeroDep: ${JSON.stringify(zeroDep)}`);
    }
  }
  assert.deepEqual(cssMismatches, [], `zero-dep CSS scanner drifted from css-hygiene.mjs:\n${cssMismatches.join('\n')}`);
});
