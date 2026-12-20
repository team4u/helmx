/**
 * @helmx/ui self-closure & architectural boundary tests:
 * CSS AST class gate, tokens.css dark/light symmetry & var() self-closure,
 * UI_SHARED_EXPORTS parity/disjointness, and standalone decoupling gate.
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import ts from 'typescript'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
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
  'FloatingPortalContainerHost',
  'DEFAULT_MODAL_DOCK_RATIO', 'MIN_MODAL_DOCK_RATIO', 'MAX_MODAL_DOCK_RATIO', 'MODAL_DOCK_RATIO_STEP',
  'clampModalDockRatio', 'stepModalDockRatio', 'formatModalDockWidthCss', 'extractModalWindowTitleText',
  'ModalWindowRegistry', 'ModalWindowManagerContext', 'useModalWindowRegistry', 'useModalWindowSnapshot',
  'useHasDockedModalWindow', 'ModalWindowProvider', 'ModalDockStageSlot', 'ModalMinimizedBar',
  'MarkdownEditorHostContext', 'MarkdownEditorHostProvider', 'useMarkdownEditorHost',
  'scrollListItemIntoView', 'useListHoverGuard', 'useHorizontalOverflow', 'DISCLOSURE_SCROLLING_ATTR',
  'EXTRA_HIGHLIGHT_LANGUAGE_NAMES', 'HIGHLIGHT_LANGUAGE_ALIASES', 'resolveHighlightLanguage',
  'registerExtraHighlightLanguages', 'getLoadedExtendedHighlightJs', 'loadExtendedHighlightJs',
  'splitHighlightedHtmlLines',
  'GITHUB_ALERT_KINDS', 'GITHUB_ALERT_ICONS', 'isGitHubAlertKind',
  'GITHUB_ALERT_MARKER_RE', 'GITHUB_ALERT_HEADER_RE', 'GITHUB_ALERT_PREFIX_RE', 'GITHUB_ALERT_ESCAPED_RE',
  'MARKDOWN_BLOCKQUOTE_PREFIX_RE', 'MARKDOWN_FENCE_MARKER_RE', 'MARKDOWN_FENCE_CLOSE_RE',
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

const stripCssComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
const parseTs = (file: string, src: string) =>
  ts.createSourceFile(file, src, ts.ScriptTarget.ES2022, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)

function listFiles(dir: string, pattern: RegExp): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (e.isDirectory()) out.push(...listFiles(full, pattern))
    else if (pattern.test(e.name)) out.push(full)
  }
  return out.sort()
}

interface TokenCollector { tokens: Set<string>; origins: Map<string, Set<string>>; file: string }

function pushTokens(c: TokenCollector, text: string): void {
  for (const tok of text.split(/\s+/)) {
    if (/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(tok) && !tok.endsWith('-')) {
      c.tokens.add(tok)
      const set = c.origins.get(tok) ?? new Set<string>()
      set.add(c.file)
      c.origins.set(tok, set)
    }
  }
}

const isWrapperExpr = (e: ts.Expression): e is ts.ParenthesizedExpression | ts.AsExpression | ts.SatisfiesExpression | ts.NonNullExpression =>
  ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)

function unwrapTypeExpression(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (isWrapperExpr(cur)) cur = cur.expression
  return cur
}

function bindingDeclaresName(b: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(b)) return b.text === name
  return b.elements.some((el) => !ts.isOmittedExpression(el) && bindingDeclaresName(el.name, name))
}

function findLocalInitializer(name: string, from: ts.Node, sf: ts.SourceFile): ts.Expression | undefined {
  const refPos = from.getStart(sf)
  for (let cur: ts.Node | undefined = from; cur !== undefined; cur = cur.parent) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isModuleBlock(cur)) {
      const top = ts.isSourceFile(cur) || ts.isModuleBlock(cur)
      for (const stmt of cur.statements) {
        if (!ts.isVariableStatement(stmt)) continue
        for (const d of stmt.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer && (top || d.getStart(sf) < refPos)) return d.initializer
        }
      }
    }
    if (ts.isFunctionLike(cur) && cur.parameters.some((p) => bindingDeclaresName(p.name, name))) return undefined
  }
  return undefined
}

function collectInClassPosition(expr: ts.Expression | undefined, sf: ts.SourceFile, c: TokenCollector, seen: Set<ts.Node>): void {
  if (!expr || seen.has(expr)) return
  seen.add(expr)
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return pushTokens(c, expr.text)
  if (ts.isJsxExpression(expr) || isWrapperExpr(expr)) return collectInClassPosition(expr.expression, sf, c, seen)
  if (ts.isTemplateExpression(expr)) {
    pushTokens(c, expr.head.text)
    let prev = expr.head.text
    for (const s of expr.templateSpans) {
      if (!prev.endsWith('-')) collectInClassPosition(s.expression, sf, c, seen)
      const lit = s.literal.text
      pushTokens(c, lit.startsWith('-') ? lit.replace(/^-[a-zA-Z0-9_-]*/, '') : lit)
      prev = lit
    }
    return
  }
  if (ts.isConditionalExpression(expr)) {
    collectInClassPosition(expr.whenTrue, sf, c, seen)
    return collectInClassPosition(expr.whenFalse, sf, c, seen)
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
      collectInClassPosition(expr.left, sf, c, seen)
      collectInClassPosition(expr.right, sf, c, seen)
    } else if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      collectInClassPosition(expr.right, sf, c, seen)
    }
    return
  }
  if (ts.isArrayLiteralExpression(expr)) {
    for (const el of expr.elements) if (!ts.isSpreadElement(el)) collectInClassPosition(el, sf, c, seen)
    return
  }
  if (ts.isIdentifier(expr)) return collectInClassPosition(findLocalInitializer(expr.text, expr, sf), sf, c, seen)
  if (ts.isElementAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const init = findLocalInitializer(expr.expression.text, expr.expression, sf)
    const target = init ? unwrapTypeExpression(init) : undefined
    if (target && ts.isObjectLiteralExpression(target)) {
      for (const p of target.properties) if (ts.isPropertyAssignment(p)) collectInClassPosition(p.initializer, sf, c, seen)
    }
    return
  }
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression
    if (ts.isIdentifier(callee) && /^(joinClass|clsx|cn)$/.test(callee.text)) {
      for (const arg of expr.arguments) collectInClassPosition(arg as ts.Expression, sf, c, seen)
    } else if (ts.isPropertyAccessExpression(callee) && /^(trim|join|filter)$/.test(callee.name.text)) {
      collectInClassPosition(callee.expression, sf, c, seen)
    }
  }
}

const isClassNameId = (name: string) => /^(className|class|[a-zA-Z]*ClassName)$/.test(name)

function collectUiClassTokens(): TokenCollector {
  const c: TokenCollector = { tokens: new Set(), origins: new Map(), file: '' }
  for (const file of listFiles(UI_SRC_DIR, /\.(ts|tsx)$/)) {
    c.file = file.slice(UI_SRC_DIR.length + 1)
    const sf = parseTs(file, readFileSync(file, 'utf8'))
    const visit = (n: ts.Node): void => {
      if ((ts.isJsxAttribute(n) || ts.isPropertyAssignment(n)) && isClassNameId(n.name.getText(sf))) {
        collectInClassPosition(n.initializer as ts.Expression | undefined, sf, c, new Set())
      } else if (ts.isBindingElement(n) && n.initializer && isClassNameId((n.propertyName ?? n.name).getText(sf))) {
        collectInClassPosition(n.initializer, sf, c, new Set())
      }
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return c
}

function extractCssVarRefs(text: string): Array<{ name: string; line: number }> {
  const refs: Array<{ name: string; line: number }> = []
  text.split('\n').forEach((line, i) => {
    for (let idx = 0; (idx = line.indexOf('var(', idx)) !== -1; idx += 4) {
      let depth = 1, j = idx + 4
      while (j < line.length && depth > 0) { if (line[j] === '(') depth++; else if (line[j] === ')') depth--; j++ }
      const inside = line.slice(idx + 4, j - 1).trim()
      const comma = inside.indexOf(',')
      const name = (comma === -1 ? inside : inside.slice(0, comma)).trim()
      if (name.startsWith('--')) refs.push({ name, line: i + 1 })
    }
  })
  return refs
}

test('@helmx/ui CSS self-closure: every literal className token in packages/ui/src is defined in packages/ui/src/**/*.css', () => {
  const cssFiles = listFiles(UI_SRC_DIR, /\.css$/)
  assert.ok(cssFiles.length >= 20, `expected colocated CSS files in packages/ui/src, got ${cssFiles.length}`)
  const stylesEntry = readFileSync(join(UI_SRC_DIR, 'styles.css'), 'utf8')
  for (const file of listFiles(join(UI_SRC_DIR, 'primitives'), /\.css$/)) {
    const base = file.slice(join(UI_SRC_DIR, 'primitives').length + 1)
    assert.ok(stylesEntry.includes(`'./primitives/${base}' layer(ui-primitives)`), `missing import for ./primitives/${base}`)
  }
  const defined = new Set<string>()
  for (const file of cssFiles) {
    for (const m of stripCssComments(readFileSync(file, 'utf8')).matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) defined.add(m[1]!)
  }
  assert.ok(defined.size > 150)
  const { tokens, origins } = collectUiClassTokens()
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
  const extractDefs = (b: string) => new Set([...b.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]!))
  const light = extractDefs(lightBlock), dark = extractDefs(darkBlock)
  const invariant = new Set(['--radius-xs', '--radius-sm', '--radius-md', '--radius-lg', '--radius-pill', '--font-sans', '--font-mono', '--font', '--code'])
  assert.deepEqual([...light].filter((t) => !dark.has(t) && !invariant.has(t)), [])
  assert.deepEqual([...dark].filter((t) => !light.has(t)), [])

  const definedTokens = new Set<string>()
  const scanTargets: Array<[string, string]> = []
  for (const file of listFiles(UI_SRC_DIR, /\.css$/)) {
    const stripped = stripCssComments(readFileSync(file, 'utf8'))
    scanTargets.push([file.slice(UI_SRC_DIR.length + 1), stripped])
    for (const m of stripped.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) definedTokens.add(m[1]!)
  }
  for (const file of listFiles(UI_SRC_DIR, /\.(ts|tsx)$/)) {
    scanTargets.push([file.slice(UI_SRC_DIR.length + 1), readFileSync(file, 'utf8')])
  }
  const referenced = new Set<string>()
  const violations: string[] = []
  for (const [rel, content] of scanTargets) {
    for (const ref of extractCssVarRefs(content)) {
      referenced.add(ref.name)
      if (!definedTokens.has(ref.name) && !(ref.name in UI_RUNTIME_CSS_VAR_ALLOWLIST)) {
        violations.push(`${rel}:${ref.line}: undefined CSS variable ${ref.name}`)
      }
    }
  }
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
  const sourceFiles = listFiles(UI_SRC_DIR, /\.(ts|tsx)$/)
  assert.ok(sourceFiles.length > 20)
  for (const file of sourceFiles) {
    const rel = file.slice(UI_SRC_DIR.length + 1)
    const sf = parseTs(file, readFileSync(file, 'utf8'))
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
