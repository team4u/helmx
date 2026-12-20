/**
 * Static CSS & TypeScript AST style-boundary scanners (`@helmx/test-kit/style-boundary`).
 *
 * Accepts the workspace `typescript` compiler module by parameter so `@helmx/test-kit`
 * keeps zero external runtime dependencies.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type ts from 'typescript'

export type TypeScriptModule = typeof ts

export interface ClassTokenScanResult {
  tokens: Set<string>
  origins: Map<string, Set<string>>
}

export interface CssVarRef {
  name: string
  line: number
}

export interface CssVarClosureOptions {
  cssFiles: readonly string[]
  sourceFiles: readonly string[]
  baseDir: string
  allowlist: Readonly<Record<string, string>>
}

export interface CssVarClosureResult {
  defined: Set<string>
  referenced: Set<string>
  violations: string[]
}

/** Strip CSS block comments while preserving newlines so line numbers stay accurate. */
export const stripCssComments = (css: string): string =>
  css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))

/** Recursively list files matching `matcher` under `dir`, sorted lexicographically. */
export function listFiles(dir: string, matcher: RegExp | ((name: string) => boolean)): string[] {
  const match = typeof matcher === 'function' ? matcher : (name: string) => matcher.test(name)
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full, match))
    else if (match(entry.name)) out.push(full)
  }
  return out.sort()
}

export const listCssFiles = (dir: string): string[] => listFiles(dir, /\.css$/)
export const listSourceFiles = (dir: string): string[] => listFiles(dir, /\.(ts|tsx)$/)

/** Parse a `.ts` or `.tsx` file into an AST with parent pointers enabled. */
export const parseTsSource = (tsMod: TypeScriptModule, file: string, src: string): ts.SourceFile =>
  tsMod.createSourceFile(file, src, tsMod.ScriptTarget.ES2022, true, file.endsWith('.tsx') ? tsMod.ScriptKind.TSX : tsMod.ScriptKind.TS)

const isClassNameId = (name: string): boolean => /^(className|class|[a-zA-Z]*ClassName)$/.test(name)

/** Collect every static class token referenced in `className`/`class`/`*ClassName` AST positions under `srcDir`. */
export function collectClassTokensInDir(tsMod: TypeScriptModule, srcDir: string): ClassTokenScanResult {
  const tokens = new Set<string>()
  const origins = new Map<string, Set<string>>()
  let currentFile = ''

  const pushTokens = (text: string): void => {
    for (const token of text.split(/\s+/)) {
      if (/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(token) && !token.endsWith('-')) {
        tokens.add(token)
        const set = origins.get(token) ?? new Set<string>()
        set.add(currentFile)
        origins.set(token, set)
      }
    }
  }

  const isWrapperExpr = (
    e: ts.Expression,
  ): e is ts.ParenthesizedExpression | ts.AsExpression | ts.SatisfiesExpression | ts.NonNullExpression =>
    tsMod.isParenthesizedExpression(e) ||
    tsMod.isAsExpression(e) ||
    tsMod.isSatisfiesExpression(e) ||
    tsMod.isNonNullExpression(e)

  const unwrapTypeExpr = (expr: ts.Expression): ts.Expression => {
    let cur = expr
    while (isWrapperExpr(cur)) cur = cur.expression
    return cur
  }

  const bindingDeclaresName = (binding: ts.BindingName, name: string): boolean =>
    tsMod.isIdentifier(binding)
      ? binding.text === name
      : binding.elements.some((el) => !tsMod.isOmittedExpression(el) && bindingDeclaresName(el.name, name))

  const findLocalInitializer = (name: string, from: ts.Node, sf: ts.SourceFile): ts.Expression | undefined => {
    const refPos = from.getStart(sf)
    for (let cur: ts.Node | undefined = from; cur !== undefined; cur = cur.parent) {
      if (tsMod.isBlock(cur) || tsMod.isSourceFile(cur) || tsMod.isModuleBlock(cur)) {
        const top = tsMod.isSourceFile(cur) || tsMod.isModuleBlock(cur)
        for (const stmt of cur.statements) {
          if (!tsMod.isVariableStatement(stmt)) continue
          for (const decl of stmt.declarationList.declarations) {
            if (tsMod.isIdentifier(decl.name) && decl.name.text === name && decl.initializer && (top || decl.getStart(sf) < refPos)) {
              return decl.initializer
            }
          }
        }
      }
      if (tsMod.isFunctionLike(cur) && cur.parameters.some((p) => bindingDeclaresName(p.name, name))) return undefined
    }
    return undefined
  }

  const collectInClassPosition = (expr: ts.Expression | undefined, sf: ts.SourceFile, seen: Set<ts.Node>): void => {
    if (!expr || seen.has(expr)) return
    seen.add(expr)
    if (tsMod.isStringLiteral(expr) || tsMod.isNoSubstitutionTemplateLiteral(expr)) return pushTokens(expr.text)
    if (tsMod.isJsxExpression(expr) || isWrapperExpr(expr)) return collectInClassPosition(expr.expression, sf, seen)
    if (tsMod.isTemplateExpression(expr)) {
      pushTokens(expr.head.text)
      let prev = expr.head.text
      for (const span of expr.templateSpans) {
        if (!prev.endsWith('-')) collectInClassPosition(span.expression, sf, seen)
        const lit = span.literal.text
        pushTokens(lit.startsWith('-') ? lit.replace(/^-[a-zA-Z0-9_-]*/, '') : lit)
        prev = lit
      }
      return
    }
    if (tsMod.isConditionalExpression(expr)) {
      collectInClassPosition(expr.whenTrue, sf, seen)
      return collectInClassPosition(expr.whenFalse, sf, seen)
    }
    if (tsMod.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind
      if (op === tsMod.SyntaxKind.QuestionQuestionToken || op === tsMod.SyntaxKind.BarBarToken) {
        collectInClassPosition(expr.left, sf, seen)
        collectInClassPosition(expr.right, sf, seen)
      } else if (op === tsMod.SyntaxKind.AmpersandAmpersandToken) {
        collectInClassPosition(expr.right, sf, seen)
      }
      return
    }
    if (tsMod.isArrayLiteralExpression(expr)) {
      for (const el of expr.elements) if (!tsMod.isSpreadElement(el)) collectInClassPosition(el, sf, seen)
      return
    }
    if (tsMod.isIdentifier(expr)) return collectInClassPosition(findLocalInitializer(expr.text, expr, sf), sf, seen)
    if (tsMod.isElementAccessExpression(expr) && tsMod.isIdentifier(expr.expression)) {
      const init = findLocalInitializer(expr.expression.text, expr.expression, sf)
      const target = init ? unwrapTypeExpr(init) : undefined
      if (target && tsMod.isObjectLiteralExpression(target)) {
        for (const prop of target.properties) if (tsMod.isPropertyAssignment(prop)) collectInClassPosition(prop.initializer, sf, seen)
      }
      return
    }
    if (tsMod.isCallExpression(expr)) {
      const callee = expr.expression
      if (tsMod.isIdentifier(callee) && /^(joinClass|clsx|cn)$/.test(callee.text)) {
        for (const arg of expr.arguments) collectInClassPosition(arg as ts.Expression, sf, seen)
      } else if (tsMod.isPropertyAccessExpression(callee) && /^(trim|join|filter)$/.test(callee.name.text)) {
        collectInClassPosition(callee.expression, sf, seen)
      }
    }
  }

  for (const file of listSourceFiles(srcDir)) {
    currentFile = file.slice(srcDir.length + 1)
    const sf = parseTsSource(tsMod, file, readFileSync(file, 'utf8'))
    const visit = (node: ts.Node): void => {
      if ((tsMod.isJsxAttribute(node) || tsMod.isPropertyAssignment(node)) && isClassNameId(node.name.getText(sf))) {
        collectInClassPosition(node.initializer as ts.Expression | undefined, sf, new Set())
      } else if (tsMod.isBindingElement(node) && node.initializer && isClassNameId((node.propertyName ?? node.name).getText(sf))) {
        collectInClassPosition(node.initializer, sf, new Set())
      }
      tsMod.forEachChild(node, visit)
    }
    visit(sf)
  }
  return { tokens, origins }
}

/** Extract `.class-name` selector tokens from CSS text (comments stripped). */
export function extractCssClassNames(css: string, target = new Set<string>()): Set<string> {
  for (const m of stripCssComments(css).matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) target.add(m[1]!)
  return target
}

/** Collect every `.class-name` selector token defined across `cssFiles`. */
export function collectDefinedCssClasses(cssFiles: readonly string[]): Set<string> {
  const defined = new Set<string>()
  for (const file of cssFiles) extractCssClassNames(readFileSync(file, 'utf8'), defined)
  return defined
}

function addCssVarDefs(stripped: string, target: Set<string>): Set<string> {
  for (const m of stripped.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) target.add(m[1]!)
  return target
}

/** Extract `--custom-property:` definitions from CSS text (comments stripped). */
export const extractCssVarDefs = (css: string, target = new Set<string>()): Set<string> =>
  addCssVarDefs(stripCssComments(css), target)

/** Extract every `var(--name)` reference and 1-based line number from CSS or TS/TSX source text. */
export function extractCssVarRefs(text: string): CssVarRef[] {
  const refs: CssVarRef[] = []
  text.split('\n').forEach((line, i) => {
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
  })
  return refs
}

/** Scan CSS definitions and CSS/source `var(--token)` usages, reporting undefined variables outside `allowlist`. */
export function scanCssVarClosure(options: CssVarClosureOptions): CssVarClosureResult {
  const defined = new Set<string>()
  const strippedByFile: Array<[string, string]> = []
  for (const file of options.cssFiles) {
    const stripped = stripCssComments(readFileSync(file, 'utf8'))
    strippedByFile.push([file, stripped])
    addCssVarDefs(stripped, defined)
  }
  const referenced = new Set<string>()
  const violations: string[] = []
  const scan = (file: string, content: string): void => {
    const rel = file.slice(options.baseDir.length + 1)
    for (const ref of extractCssVarRefs(content)) {
      referenced.add(ref.name)
      if (!defined.has(ref.name) && !(ref.name in options.allowlist)) {
        violations.push(`${rel}:${ref.line}: undefined CSS variable ${ref.name}`)
      }
    }
  }
  for (const [file, stripped] of strippedByFile) scan(file, stripped)
  for (const file of options.sourceFiles) scan(file, readFileSync(file, 'utf8'))
  return { defined, referenced, violations }
}
