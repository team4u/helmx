import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import ts from 'typescript'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_PACKAGES_DIR = join(__dirname, '../..')
const STYLES_DIR = join(__dirname, '../src/styles')
const UI_SRC_DIR = join(__dirname, '../../ui/src')
const SDK_SRC_DIR = join(__dirname, '../../plugin-client/src')

const stripCssComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
const isPluginClientFile = (file: string) => file.split(sep).join('/').includes('/client/')

function listFiles(dir: string, filter: (name: string) => boolean): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full, filter))
    else if (filter(entry.name)) out.push(full)
  }
  return out.sort()
}
const listCssFiles = (dir: string) => listFiles(dir, (n) => n.endsWith('.css'))
const listSourceFiles = (dir: string) => listFiles(dir, (n) => /\.(ts|tsx)$/.test(n))

const PLUGIN_PRIVATE_CLASS_PREFIXES = ['workflow-', 'subagent-', 'execution-', 'wf-', 'tg-', 'magpie-', 'tiers-', 'plan-'] as const

const SDK_SEMANTIC_CLASS_ALLOWLIST: Readonly<Record<string, string>> = {
  'composer-model-refresh-btn': 'ModelPicker refresh button semantic anchor; visuals carried by btn family',
  'composer-model-level-chip': 'ModelPicker level chip semantic anchor; visuals carried by segmented-control-btn',
  'is-empty': 'TemplateSlotComposer empty inline slot semantic state marker',
  'template-slot-edit-btn': 'TemplateSlotComposer edit-as-text action semantic anchor; visuals carried by Button',
  'template-slot-clear-btn': 'TemplateSlotComposer clear action semantic anchor; visuals carried by IconButton',
}

const RUNTIME_CSS_VAR_ALLOWLIST: Readonly<Record<string, string>> = {
  '--palette-vvh': 'OmniboxModal.tsx sets --palette-vvh dynamically from visualViewport.height',
  '--dialog-layer-z': '@helmx/ui Dialog/AlertDialog sets --dialog-layer-z inline for nested overlays',
  '--helmx-split-ratio': 'App.tsx sets --helmx-split-ratio inline for desktop resizable split panes',
  '--radix-popper-transform-origin': 'Radix Popper runtime CSS custom property for enter origin',
  '--radix-popper-available-height': 'Radix Popper size middleware sets available height inline',
  '--radix-popover-trigger-width': 'Radix Popover runtime CSS custom property for trigger width',
  '--radix-popover-content-available-width': 'Radix Popover runtime CSS custom property for available width',
  '--radix-popover-content-available-height': 'Radix Popover runtime CSS custom property for available height',
  '--radix-select-trigger-width': 'Radix Select runtime CSS custom property',
  '--radix-select-content-available-width': 'Radix Select runtime CSS custom property',
  '--radix-select-content-available-height': 'Radix Select runtime CSS custom property',
  '--radix-dropdown-menu-content-available-height': 'Radix DropdownMenu runtime CSS custom property',
}

interface TokenCollector { tokens: Set<string>; origins: Map<string, Set<string>>; file: string }

function pushTokens(c: TokenCollector, text: string): void {
  for (const token of text.split(/\s+/)) {
    if (/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(token) && !token.endsWith('-')) {
      c.tokens.add(token)
      const origins = c.origins.get(token) ?? new Set<string>()
      origins.add(c.file)
      c.origins.set(token, origins)
    }
  }
}

function unwrapTypeExpr(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isNonNullExpression(cur)) cur = cur.expression
  return cur
}

function bindingDeclaresName(binding: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(binding)) return binding.text === name
  return binding.elements.some((el) => !ts.isOmittedExpression(el) && bindingDeclaresName(el.name, name))
}

function findLocalInitializer(name: string, fromNode: ts.Node, sf: ts.SourceFile): ts.Expression | undefined {
  const refPos = fromNode.getStart(sf)
  for (let cur: ts.Node | undefined = fromNode; cur !== undefined; cur = cur.parent) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isModuleBlock(cur)) {
      const top = ts.isSourceFile(cur) || ts.isModuleBlock(cur)
      for (const stmt of cur.statements) {
        if (!ts.isVariableStatement(stmt)) continue
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer !== undefined && (top || decl.getStart(sf) < refPos)) return decl.initializer
        }
      }
    }
    if (ts.isFunctionLike(cur) && cur.parameters.some((p) => bindingDeclaresName(p.name, name))) return undefined
  }
  return undefined
}

function collectInClassPosition(expr: ts.Expression | undefined, sf: ts.SourceFile, c: TokenCollector, seen: Set<ts.Node>): void {
  if (expr === undefined || seen.has(expr)) return
  seen.add(expr)
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return pushTokens(c, expr.text)
  if (ts.isJsxExpression(expr)) return collectInClassPosition(expr.expression, sf, c, seen)
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isNonNullExpression(expr)) {
    return collectInClassPosition(expr.expression, sf, c, seen)
  }
  if (ts.isTemplateExpression(expr)) {
    pushTokens(c, expr.head.text)
    let prev = expr.head.text
    for (const span of expr.templateSpans) {
      if (!prev.endsWith('-')) collectInClassPosition(span.expression, sf, c, seen)
      const lit = span.literal.text
      pushTokens(c, lit.startsWith('-') ? lit.replace(/^-[a-zA-Z0-9_-]*/, '') : lit)
      prev = lit
    }
    return
  }
  if (ts.isConditionalExpression(expr)) {
    collectInClassPosition(expr.whenTrue, sf, c, seen)
    collectInClassPosition(expr.whenFalse, sf, c, seen)
    return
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
  if (ts.isIdentifier(expr)) {
    const init = findLocalInitializer(expr.text, expr, sf)
    if (init !== undefined) collectInClassPosition(init, sf, c, seen)
    return
  }
  if (ts.isElementAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const init = findLocalInitializer(expr.expression.text, expr.expression, sf)
    if (init !== undefined) {
      const target = unwrapTypeExpr(init)
      if (ts.isObjectLiteralExpression(target)) {
        for (const prop of target.properties) if (ts.isPropertyAssignment(prop)) collectInClassPosition(prop.initializer, sf, c, seen)
      }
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

function collectSdkClassTokens(): TokenCollector {
  const c: TokenCollector = { tokens: new Set(), origins: new Map(), file: '' }
  for (const file of listSourceFiles(SDK_SRC_DIR)) {
    c.file = file.slice(SDK_SRC_DIR.length + 1)
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    const visit = (node: ts.Node): void => {
      if (ts.isJsxAttribute(node) && isClassNameId(node.name.getText(sf))) collectInClassPosition(node.initializer as ts.Expression | undefined, sf, c, new Set())
      else if (ts.isPropertyAssignment(node) && isClassNameId(node.name.getText(sf))) collectInClassPosition(node.initializer, sf, c, new Set())
      else if (ts.isBindingElement(node) && node.initializer !== undefined && isClassNameId((node.propertyName ?? node.name).getText(sf))) collectInClassPosition(node.initializer, sf, c, new Set())
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return c
}

function extractCssVarRefs(text: string): Array<{ name: string; line: number }> {
  const refs: Array<{ name: string; line: number }> = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    for (let idx = 0; (idx = line.indexOf('var(', idx)) !== -1; idx += 4) {
      let depth = 1, j = idx + 4
      while (j < line.length && depth > 0) {
        if (line[j] === '(') depth++
        else if (line[j] === ')') depth--
        j++
      }
      const inside = line.slice(idx + 4, j - 1).trim()
      const comma = inside.indexOf(',')
      const name = (comma === -1 ? inside : inside.slice(0, comma)).trim()
      if (name.startsWith('--')) refs.push({ name, line: i + 1 })
    }
  }
  return refs
}

test('样式边界：宿主与 @helmx/ui 分片零插件私有类名选择器', () => {
  const shards = [...listCssFiles(UI_SRC_DIR), ...listCssFiles(STYLES_DIR)].map((file) => ({ name: file.slice(REPO_PACKAGES_DIR.length + 1), css: readFileSync(file, 'utf8') }))
  assert.ok(shards.length > 0)
  for (const { name, css } of shards) {
    for (const prefix of PLUGIN_PRIVATE_CLASS_PREFIXES) {
      assert.ok(!css.includes(`.${prefix}`), `样式分片 ${name} 不得选择插件私有类名 .${prefix}*`)
    }
  }
})

test('样式边界：@helmx/plugin-client 字面 className 词元 ⊆ (@helmx/ui ∪ 宿主 CSS) ∪ 显式语义类登记', () => {
  const definedClasses = new Set<string>()
  for (const file of [...listCssFiles(UI_SRC_DIR), ...listCssFiles(STYLES_DIR)]) {
    for (const match of stripCssComments(readFileSync(file, 'utf8')).matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) definedClasses.add(match[1]!)
  }
  assert.ok(definedClasses.size > 500)

  const { tokens, origins } = collectSdkClassTokens()
  assert.ok(tokens.size >= 40)
  for (const expected of ['composer-model-popover', 'helmx-model-picker-field', 'helmx-model-picker-trigger', 'helmx-model-picker-sm', 'popover-item-active', 'segmented-control-btn', 'tool-call-details', 'trace-expanded-body']) {
    assert.ok(tokens.has(expected), `missing .${expected}`)
  }

  const violations = [...tokens].sort().filter((t) => !definedClasses.has(t) && !(t in SDK_SEMANTIC_CLASS_ALLOWLIST))
    .map((t) => `.${t} <- ${[...(origins.get(t) ?? [])].join(', ')}`)
  assert.deepEqual(violations, [])

  for (const [name, reason] of Object.entries(SDK_SEMANTIC_CLASS_ALLOWLIST)) {
    assert.ok(reason.trim().length > 0 && tokens.has(name) && !definedClasses.has(name), `allowlist drift: .${name}`)
  }
})

test('样式边界：@helmx/ui、Web 宿主、SDK 与内置插件客户端内全部 var(--token) 必须已定义或登记', () => {
  const webSrcDir = join(__dirname, '../src')
  const pluginsSrcDir = join(__dirname, '../../plugins/src')
  const uiCss = listCssFiles(UI_SRC_DIR), webCss = listCssFiles(webSrcDir), pluginCss = listCssFiles(pluginsSrcDir).filter(isPluginClientFile)
  assert.ok(uiCss.length > 0 && webCss.length > 0 && pluginCss.length > 0)

  const definedTokens = new Set<string>()
  const strippedByFile = new Map<string, string>()
  for (const file of [...uiCss, ...webCss, ...pluginCss]) {
    const stripped = stripCssComments(readFileSync(file, 'utf8'))
    strippedByFile.set(file, stripped)
    for (const m of stripped.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) definedTokens.add(m[1]!)
  }
  assert.ok(definedTokens.size > 50)

  const referenced = new Set<string>()
  const violations: string[] = []
  const scan = (file: string, content: string) => {
    const rel = file.slice(REPO_PACKAGES_DIR.length + 1)
    for (const ref of extractCssVarRefs(content)) {
      referenced.add(ref.name)
      if (!definedTokens.has(ref.name) && !(ref.name in RUNTIME_CSS_VAR_ALLOWLIST)) violations.push(`${rel}:${ref.line}: undefined CSS variable ${ref.name}`)
    }
  }
  for (const [file, stripped] of strippedByFile.entries()) scan(file, stripped)
  for (const file of [...listSourceFiles(UI_SRC_DIR), ...listSourceFiles(webSrcDir), ...listSourceFiles(SDK_SRC_DIR), ...listSourceFiles(pluginsSrcDir).filter(isPluginClientFile)]) {
    scan(file, readFileSync(file, 'utf8'))
  }
  assert.deepEqual(violations, [])

  for (const [name, reason] of Object.entries(RUNTIME_CSS_VAR_ALLOWLIST)) {
    assert.ok(reason.trim().length > 0 && referenced.has(name), `runtime var allowlist drift: ${name}`)
  }
})

test('输入区浮层契约：ComposerPopover 仅经 CompletionPopoverShell 构建，零裸 Popover 壳与历史独立样式', () => {
  const file = join(__dirname, '../src/conversation/ComposerPopover.tsx')
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX)
  const uiImports = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== '@helmx/ui') continue
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) uiImports.add((el.propertyName ?? el.name).text)
    }
  }
  assert.ok(uiImports.has('CompletionPopoverShell'), 'ComposerPopover.tsx must use CompletionPopoverShell')
  for (const forbidden of ['Popover', 'PopoverRoot', 'PopoverTrigger', 'PopoverAnchor', 'PopoverContent']) {
    assert.ok(!uiImports.has(forbidden), `ComposerPopover.tsx must not hand-roll raw @helmx/ui ${forbidden}`)
  }
  const widgetsCss = stripCssComments(readFileSync(join(STYLES_DIR, 'composer-widgets.css'), 'utf8'))
  assert.ok(!widgetsCss.includes('.composer-history-popover'), 'composer-widgets.css must not define parallel .composer-history-popover shell styles')
})
