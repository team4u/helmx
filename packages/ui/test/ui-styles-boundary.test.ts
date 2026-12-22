/**
 * @helmx/ui self-closure & architectural boundary tests:
 * CSS AST class gate, tokens.css dark/light symmetry & var() self-closure,
 * UI_SHARED_EXPORTS parity/disjointness, and standalone decoupling gate.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import ts from 'typescript'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import {
  collectClassTokensInDir,
  collectDefinedCssClasses,
  extractCssVarDefs,
  listCssFiles,
  listSourceFiles,
  parseTsSource,
  scanCssVarClosure,
  stripCssComments,
} from '@helmx/test-kit/style-boundary'
import * as HelmxUi from '../src/index.js'

const UI_SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '../src')

const UI_HOST_EXPORTS = [
  'UiScopeContext', 'UI_STATE_STORAGE_PREFIX', 'DEFAULT_UI_STATE_MAX_BYTES', 'DEFAULT_UI_STATE_MAX_SCOPES',
  'UiStateStore', 'UiStateStoreContext', 'UiStateScopeContext', 'useUiStateStore', 'useUiStateScope', 'UiStateProvider',
  'UiLocaleContext', 'ScreenHostContext', 'useScreenHost', 'ScreenTopbarTrailingContext', 'useScreenTopbarTrailing',
  'ScreenTopbarNavigationContext', 'useScreenTopbarNavigation',
  'ScreenFrame', 'TabCountButton', 'TabSwitcherDialog', 'MobileActionSheet',
  'HORIZONTAL_SWIPE_EDGE_GUARD_PX', 'HORIZONTAL_SWIPE_LOCK_DISTANCE_PX', 'HORIZONTAL_SWIPE_DIRECTION_RATIO',
  'HORIZONTAL_SWIPE_THRESHOLD_PX', 'HORIZONTAL_SWIPE_LOCK_MAX_DELAY_MS', 'HORIZONTAL_SWIPE_MAX_DURATION_MS',
  'beginHorizontalSwipe', 'moveHorizontalSwipe', 'endHorizontalSwipe', 'resolveAdjacentSwipeValue',
  'hasActiveHorizontalSwipeSelection', 'isHorizontalSwipeExcludedTarget', 'useIsomorphicLayoutEffect',
  'FieldContext', 'useFieldContext', 'useFieldControlProps', 'mergeAriaDescribedBy',
  'subscribeOverlayStack', 'getOpenOverlayCount', 'useHasOpenOverlay', 'useDialogFocusReturn',
  'OverlayLayerContext', 'FloatingLayerRegistryContext', 'useRegisterFloatingLayer',
  'findTopOpenPopper', 'dispatchCloseWatcherEscape', 'useCloseWatcher',
  'FloatingPortalContainerHost', 'WindowViewportProvider', 'useWindowHeader',
  'DEFAULT_MODAL_DOCK_RATIO', 'MIN_MODAL_DOCK_RATIO', 'MAX_MODAL_DOCK_RATIO', 'MODAL_DOCK_RATIO_STEP',
  'clampModalDockRatio', 'stepModalDockRatio', 'formatModalDockWidthCss', 'extractModalWindowTitleText',
  'ModalWindowRegistry', 'ModalWindowManagerContext', 'useModalWindowRegistry', 'useModalWindowSnapshot',
  'useHasDockedModalWindow', 'ModalWindowProvider', 'ModalDockStageSlot', 'ModalMinimizedBar',
  'MarkdownEditorHostContext', 'MarkdownEditorHostProvider', 'useMarkdownEditorHost',
  'scrollListItemIntoView', 'useListHoverGuard', 'useHorizontalOverflow', 'DISCLOSURE_SCROLLING_ATTR',
  'resolveHighlightLanguage', 'getLoadedExtendedHighlightJs', 'loadExtendedHighlightJs', 'splitHighlightedHtmlLines',
  'GITHUB_ALERT_KINDS', 'GITHUB_ALERT_ICONS', 'isGitHubAlertKind', 'GITHUB_ALERT_MARKER_RE', 'GITHUB_ALERT_HEADER_RE',
  'matchMarkdownFenceOpen', 'isMarkdownFenceClose',
] as const

const UI_SEMANTIC_CLASS_ALLOWLIST: Readonly<Record<string, string>> = {
  'primary-drawer-id': 'DetailDrawer meta-line semantic marker; visuals carried by sibling mono/text-subtle',
  'helmx-select-multi': 'MultiSelect root semantic marker; visuals carried by sibling .helmx-select and .helmx-select-multi-option',
}

const UI_RUNTIME_CSS_VAR_ALLOWLIST: Readonly<Record<string, string>> = {
  '--dialog-layer-z': 'Dialog/AlertDialog sets --dialog-layer-z inline for nested overlay stacking',
  '--radix-popper-transform-origin': 'Radix Popper runtime CSS custom property',
  '--radix-select-trigger-width': 'Radix Select runtime CSS custom property',
  '--radix-select-content-available-width': 'Radix Select runtime CSS custom property',
  '--radix-select-content-available-height': 'Radix Select runtime CSS custom property',
  '--radix-dropdown-menu-content-available-height': 'Radix DropdownMenu runtime CSS custom property',
  '--radix-popover-content-available-height': 'Radix Popover runtime CSS custom property',
}

test('@helmx/ui CSS self-closure: every literal className token in packages/ui/src is defined in packages/ui/src/**/*.css', () => {
  const cssFiles = listCssFiles(UI_SRC_DIR)
  assert.ok(cssFiles.length >= 20, `expected colocated CSS files in packages/ui/src, got ${cssFiles.length}`)
  const stylesEntry = readFileSync(join(UI_SRC_DIR, 'styles.css'), 'utf8')
  for (const file of listCssFiles(join(UI_SRC_DIR, 'primitives'))) {
    const base = file.slice(join(UI_SRC_DIR, 'primitives').length + 1)
    assert.ok(stylesEntry.includes(`'./primitives/${base}' layer(ui-primitives)`), `missing import for ./primitives/${base}`)
  }
  const defined = collectDefinedCssClasses(cssFiles)
  assert.ok(defined.size > 150)
  const { tokens, origins } = collectClassTokensInDir(ts, UI_SRC_DIR)
  assert.ok(tokens.size >= 140, `expected >= 140 class tokens, got ${tokens.size}`)
  const violations = [...tokens].sort().filter((t) => !defined.has(t) && !(t in UI_SEMANTIC_CLASS_ALLOWLIST))
    .map((t) => `.${t} <- ${[...(origins.get(t) ?? [])].join(', ')}`)
  assert.deepEqual(violations, [], `undefined CSS classes:\n${violations.join('\n')}`)
  for (const [name, reason] of Object.entries(UI_SEMANTIC_CLASS_ALLOWLIST)) {
    assert.ok(reason.trim().length > 0 && tokens.has(name) && !defined.has(name), `stale allowlist entry .${name}`)
  }
})

test('@helmx/ui tokens.css dark/light symmetry and var(--token) self-closure', () => {
  const tokensCss = stripCssComments(readFileSync(join(UI_SRC_DIR, 'tokens.css'), 'utf8'))
  const lightBlock = tokensCss.match(/:root,\s*:root\[data-theme='light'\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
  const darkBlock = tokensCss.match(/:root\[data-theme='dark'\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
  assert.ok(lightBlock !== '' && darkBlock !== '', 'tokens.css must declare both light and dark blocks')
  const light = extractCssVarDefs(lightBlock), dark = extractCssVarDefs(darkBlock)
  const invariant = new Set(['--radius-xs', '--radius-sm', '--radius-md', '--radius-lg', '--radius-pill', '--font-sans', '--font-mono', '--font', '--code'])
  assert.deepEqual([...light].filter((t) => !dark.has(t) && !invariant.has(t)), [])
  assert.deepEqual([...dark].filter((t) => !light.has(t)), [])

  const { referenced, violations } = scanCssVarClosure({
    cssFiles: listCssFiles(UI_SRC_DIR),
    sourceFiles: listSourceFiles(UI_SRC_DIR),
    baseDir: UI_SRC_DIR,
    allowlist: UI_RUNTIME_CSS_VAR_ALLOWLIST,
  })
  assert.deepEqual(violations, [], `undefined CSS vars:\n${violations.join('\n')}`)
  for (const name of Object.keys(UI_RUNTIME_CSS_VAR_ALLOWLIST)) assert.ok(referenced.has(name), `unused allowlist var ${name}`)
})

test('@helmx/ui exports parity with UI_SHARED_EXPORTS + UI_HOST_EXPORTS and disjoint from PLUGIN_CLIENT_SHARED_EXPORTS', () => {
  assert.deepEqual(Object.keys(HelmxUi).sort(), [...UI_SHARED_EXPORTS, ...UI_HOST_EXPORTS].sort())
  for (const name of UI_SHARED_EXPORTS) assert.ok((HelmxUi as Record<string, unknown>)[name] !== undefined, `undefined export ${name}`)
  const uiSet = new Set<string>(UI_SHARED_EXPORTS)
  assert.deepEqual(PLUGIN_CLIENT_SHARED_EXPORTS.filter((n) => uiSet.has(n)), [])
})

test('@helmx/ui decoupling: zero imports of @helmx/plugin-client, plugin runtime contexts, or .css in packages/ui/src', () => {
  const sourceFiles = listSourceFiles(UI_SRC_DIR)
  assert.ok(sourceFiles.length > 20)
  for (const file of sourceFiles) {
    const rel = file.slice(UI_SRC_DIR.length + 1)
    const sf = parseTsSource(ts, file, readFileSync(file, 'utf8'))
    for (const stmt of sf.statements) {
      if ((!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
      const spec = stmt.moduleSpecifier.text
      assert.ok(!spec.startsWith('@helmx/plugin-client'), `${rel} imports ${spec}`)
      assert.ok(!spec.endsWith('.css'), `${rel} imports CSS ${spec}`)
    }
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) {
        assert.notEqual(n.text, 'PluginClientContext', `${rel} references PluginClientContext`)
        assert.notEqual(n.text, 'PluginClientHostContext', `${rel} references PluginClientHostContext`)
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
})
