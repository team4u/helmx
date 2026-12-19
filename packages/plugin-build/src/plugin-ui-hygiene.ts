/**
 * Static UI and CSS hygiene scanner (single source of truth for `doctorPluginDir` and `pnpm check:hygiene`).
 * Lazy-loads `@babel/parser` and `postcss` with zero `typescript` runtime dependency.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import type * as BabelParser from '@babel/parser';
import type PostcssNamespace from 'postcss';
import type { AnyNode } from 'postcss';

export type PluginUiHygieneRule =
  | 'no-native-select'
  | 'no-search-input'
  | 'no-ui-emoji'
  | 'no-raw-control-class'
  | 'no-positive-tabindex'
  | 'no-nested-interactive'
  | 'no-unconditional-keydown-stop'
  | 'no-raw-global-keydown-in-plugin'
  | 'hover-media-gate'
  | 'focus-ring-erasure'
  | 'ellipsis-vertical-clip';

export interface PluginUiHygieneViolation {
  file: string;
  line: number;
  rule: PluginUiHygieneRule;
  message: string;
}

const requireFromPkg = createRequire(import.meta.url);
let cachedBabelParser: typeof BabelParser | undefined;
let cachedPostcss: typeof PostcssNamespace | undefined;
const getBabelParser = (): typeof BabelParser => (cachedBabelParser ??= requireFromPkg('@babel/parser'));
const getPostcss = (): typeof PostcssNamespace => (cachedPostcss ??= requireFromPkg('postcss'));

const UI_EMOJI_PATTERN =
  /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2764}])/u;
const RAW_CONTROL_CLASS_TOKEN_RE =
  /^(?:btn(?:-[a-z0-9_-]+)?|input(?:-sm)?|section-flat|form-grid|kv-list|tabs-bar|tab-btn|modal(?:-[a-z0-9_-]+)?|dropdown-panel|kbd-hint|card|trace-row(?:-left|-right|-chevron|-link|-error)?|trace-entry(?:-error)?|trace-tool-name|trace-tool-summary|trace-io-toggle(?:-open)?|trace-block(?:-head|-view)?|trace-group-summary(?:-multi|-error)?|trace-group-(?:leading|title|badge|badge-error|meta))$/;
const TEMPLATE_EXPR_PLACEHOLDER = '___expr___';

// --- CSS hygiene (PostCSS AST: hover-media-gate, focus-ring-erasure, ellipsis-vertical-clip) ---

const HOVER_FEATURE_RE = /\(\s*hover\s*:\s*(hover|none)\s*\)/g;
const CSS_STRING_RE = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
const ZERO_LENGTH_RE = /^0(?:[a-z%]+)?$/i;
const BORDER_PROP_RE = /^border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?$/;
const FOCUS_TOKEN_RE = /--(?:border-focus|field-border-focus|accent|focus-ring-soft)\b/;
const UNITLESS_OR_EM_RE = /^(\d+(?:\.\d+)?)(?:em)?$/i;
const MIN_ELLIPSIS_LH = 1.35;

const normSel = (sel: string): string => sel.replace(/\s+/g, ' ').trim();

function hasPseudo(selector: string, re: RegExp): boolean {
  let rest = selector.replace(CSS_STRING_RE, ' ');
  for (let prev = ''; rest !== prev; ) {
    prev = rest;
    rest = rest.replace(/:not\([^()]*\)/g, '');
  }
  return re.test(rest);
}

function isHoverMediaGate(params: string, splitComma: (v: string) => string[]): boolean {
  const branches = splitComma(params).filter(Boolean);
  if (!branches.length) return false;
  const kinds = branches.map((b) => {
    if (/^not\b/i.test(b)) return null;
    const feats = Array.from(b.matchAll(HOVER_FEATURE_RE), (m) => m[1]);
    return feats.includes('hover') ? 'hover' : feats.includes('none') ? 'none' : null;
  });
  return kinds.every((k) => k === 'hover') || kinds.every((k) => k === 'none');
}

function extractHasInnerSelectors(selector: string, splitComma: (v: string) => string[]): string[] {
  const out: string[] = [];
  const lower = selector.toLowerCase();
  for (let idx = 0; ; ) {
    const pos = lower.indexOf(':has(', idx);
    if (pos === -1) break;
    let depth = 0;
    let end = -1;
    for (let j = pos + 4; j < selector.length; j += 1) {
      if (selector[j] === '(') depth += 1;
      else if (selector[j] === ')' && --depth === 0) {
        end = j;
        break;
      }
    }
    if (end === -1) break;
    for (const part of splitComma(selector.slice(pos + 5, end))) {
      const cleaned = normSel(part.replace(/^[>+~]\s*/, ''));
      if (cleaned) out.push(cleaned);
    }
    idx = end + 1;
  }
  return out;
}

export function scanPluginCssUiHygiene(filePath: string, css: string): PluginUiHygieneViolation[] {
  if (!css.trim()) return [];
  const postcss = getPostcss();
  const splitComma = (v: string) => postcss.list.comma(v);
  const root = postcss.parse(css, { from: filePath });
  const violations: PluginUiHygieneViolation[] = [];
  const delegated = new Set<string>();
  const erasureCandidates: Array<{ line: number; selector: string; selectors: string[] }> = [];
  const push = (line: number, rule: PluginUiHygieneRule, message: string) => violations.push({ file: filePath, line, rule, message });

  root.walkRules((rule) => {
    let hasHoverGate = false;
    for (let p = rule.parent as AnyNode | undefined; p && p.type !== 'root'; p = p.parent as AnyNode | undefined) {
      if (p.type !== 'atrule') continue;
      const name = p.name.toLowerCase();
      if (name.endsWith('keyframes')) return;
      if (name === 'media' && isHoverMediaGate(p.params, splitComma)) hasHoverGate = true;
    }

    const line = rule.source?.start?.line ?? 1;
    const selector = rule.selector;
    const shortSel = normSel(selector).slice(0, 120);
    if (selector && hasPseudo(selector, /:hover\b/) && !hasHoverGate) {
      push(line, 'hover-media-gate', `":hover" rule must sit inside @media (hover: hover) or @media (hover: none): ${shortSel}`);
    }

    let erasesOutline = false;
    let erasesBoxShadow = false;
    let hasOutline = false;
    let hasBoxShadow = false;
    let hasExplicitFocus = false;
    let hasVisualBar = false;
    let hasEllipsis = false;
    let hasLineClamp = false;
    let hasOverflowDecl = false;
    let overflowX: string | undefined;
    let overflowY: string | undefined;
    let hasMinWidth = false;
    let tightLineHeight: string | undefined;

    for (const child of rule.nodes) {
      if (child.type !== 'decl') continue;
      const prop = child.prop.trim().toLowerCase();
      const rawVal = child.value.trim();
      const cleanVal = rawVal.replace(/\s*!important\s*$/i, '').trim();
      if (!prop || !cleanVal) continue;
      const val = rawVal.toLowerCase();
      const clean = cleanVal.toLowerCase();

      if (FOCUS_TOKEN_RE.test(rawVal)) hasExplicitFocus = hasVisualBar = true;
      if (prop === 'outline' || prop === 'outline-style' || prop === 'outline-width') {
        erasesOutline = (prop !== 'outline-width' && val === 'none') || (prop !== 'outline-style' && ZERO_LENGTH_RE.test(val));
        hasOutline = !erasesOutline;
        if (hasOutline) hasVisualBar = true;
      } else if (prop === 'box-shadow') {
        erasesBoxShadow = val === 'none';
        hasBoxShadow = !erasesBoxShadow;
        if (hasBoxShadow) hasVisualBar = true;
      } else if (BORDER_PROP_RE.test(prop) && val !== 'none' && val !== 'transparent' && !ZERO_LENGTH_RE.test(val)) {
        hasExplicitFocus = hasVisualBar = true;
      } else if (
        (prop === 'opacity' && !ZERO_LENGTH_RE.test(val)) ||
        ((prop === 'background' || prop === 'background-color') && val !== 'none' && val !== 'transparent')
      ) {
        hasVisualBar = true;
      } else if (prop === 'text-overflow') {
        hasEllipsis = /\bellipsis\b/.test(clean);
      } else if (prop === '-webkit-line-clamp' || prop === 'line-clamp') {
        hasLineClamp = clean !== 'none' && clean !== '0';
      } else if (prop === 'overflow') {
        hasOverflowDecl = true;
        const parts = clean.split(/\s+/).filter(Boolean);
        if (parts.length) [overflowX, overflowY] = [parts[0], parts[1] ?? parts[0]];
      } else if (prop === 'overflow-x' || prop === 'overflow-inline') {
        hasOverflowDecl = true;
        overflowX = clean;
      } else if (prop === 'overflow-y' || prop === 'overflow-block') {
        hasOverflowDecl = true;
        overflowY = clean;
      } else if (prop === 'min-width' || prop === 'min-inline-size') {
        hasMinWidth = true;
      } else if (prop === 'line-height') {
        const m = UNITLESS_OR_EM_RE.exec(clean);
        const n = m ? Number.parseFloat(m[1]!) : Number.NaN;
        tightLineHeight = Number.isFinite(n) && n < MIN_ELLIPSIS_LH ? cleanVal : undefined;
      }
    }

    if (selector && hasEllipsis && !hasLineClamp) {
      if (hasOverflowDecl) {
        if ((overflowY !== undefined && overflowY !== 'visible') || (overflowX !== undefined && overflowX !== 'clip')) {
          push(
            line,
            'ellipsis-vertical-clip',
            `single-line text-overflow: ellipsis must clip horizontally only with "overflow-x: clip" and "min-width: 0" (never "overflow: hidden", "overflow-x: hidden", or "overflow-y: hidden") so ascenders/descenders are not clipped: ${shortSel}`,
          );
        } else if (overflowX === 'clip' && !hasMinWidth) {
          push(
            line,
            'ellipsis-vertical-clip',
            `single-line text-overflow: ellipsis with "overflow-x: clip" must declare "min-width" (e.g. "min-width: 0") so flex/grid items can shrink: ${shortSel}`,
          );
        }
      }
      if (tightLineHeight !== undefined) {
        push(
          line,
          'ellipsis-vertical-clip',
          `single-line text-overflow: ellipsis must not set tight line-height (${tightLineHeight} < ${MIN_ELLIPSIS_LH}); use >= ${MIN_ELLIPSIS_LH} or normal: ${shortSel}`,
        );
      }
    }

    if (hasExplicitFocus || hasOutline || hasBoxShadow) {
      for (const sel of rule.selectors) {
        for (const inner of extractHasInnerSelectors(sel, splitComma)) if (hasPseudo(inner, /:focus-visible\b/)) delegated.add(inner);
      }
    }
    if (hasVisualBar) {
      for (const sel of rule.selectors) {
        const m = /^([\s\S]*?:focus-visible)\s*::?(?:after|before)\b/i.exec(sel);
        if (m && hasPseudo(m[1]!, /:focus-visible\b/)) delegated.add(normSel(m[1]!));
      }
    }
    if (erasesOutline && erasesBoxShadow && !hasExplicitFocus) {
      erasureCandidates.push({ line, selector, selectors: rule.selectors });
    }
  });

  for (const r of erasureCandidates) {
    const branches = r.selectors.filter((s) => hasPseudo(s, /:focus-visible\b/));
    if (!branches.length || branches.every((b) => delegated.has(normSel(b)))) continue;
    push(
      r.line,
      'focus-ring-erasure',
      `":focus-visible" rule erases both outline and box-shadow without an explicit focus border/ring (border-color, border, --border-focus, --field-border-focus, --accent, or --focus-ring-soft): ${normSel(r.selector).slice(0, 120)}`,
    );
  }
  return violations.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

// --- TSX hygiene (@babel/parser AST, 8 rules) -------------------------------

interface AstNode {
  type: string;
  loc?: { start: { line: number; column: number }; end: { line: number; column: number } } | null;
  [key: string]: unknown;
}

const AST_SKIP_KEYS = new Set('type loc start end extra leadingComments trailingComments innerComments comments tokens errors'.split(' '));
const WRAPPER_EXPR_TYPES = new Set('ParenthesizedExpression TSAsExpression TSSatisfiesExpression TSNonNullExpression TSTypeAssertion'.split(' '));
const CLASS_HELPER_NAMES = new Set('clsx cx cn joinClass joinClasses classNames'.split(' '));
const CLASS_CHAIN_METHODS = new Set(['join', 'filter', 'trim']);
const INTERACTIVE_TAGS = new Set(['button', 'a', 'Button', 'IconButton']);
const POSITIVE_INT_RE = /^\+?[1-9]\d*$/;
const INTRINSIC_TAG_RE = /^[a-z][a-z0-9-]*$/;
const ALLOW_GLOBAL_KEYDOWN_RE =
  /(?:\/\/\s*helmx-hygiene-allow\(no-raw-global-keydown-in-plugin\)\s*:\s*\S|\/\*\s*helmx-hygiene-allow\(no-raw-global-keydown-in-plugin\)\s*:\s*(?!\*\/)\S)/;

const isAstNode = (v: unknown): v is AstNode => v !== null && typeof v === 'object' && typeof (v as { type?: unknown }).type === 'string';
const nodeLine = (n: AstNode | null | undefined, fallback = 1): number => n?.loc?.start.line ?? fallback;

function unwrapExpr(node: AstNode): AstNode {
  let cur = node;
  while (WRAPPER_EXPR_TYPES.has(cur.type)) cur = cur.expression as AstNode;
  return cur;
}

const memberPropName = (n: AstNode): string | null =>
  (n.type === 'MemberExpression' || n.type === 'OptionalMemberExpression') && !n.computed && (n.property as AstNode).type === 'Identifier'
    ? ((n.property as AstNode).name as string)
    : null;

function walkExprBranches(rawNode: AstNode, onLeaf: (node: AstNode, recurse: (n: AstNode) => void) => void): void {
  const visit = (raw: AstNode): void => {
    const node = unwrapExpr(raw);
    if (node.type === 'ConditionalExpression') {
      visit(node.consequent as AstNode);
      visit(node.alternate as AstNode);
    } else if (node.type === 'LogicalExpression') {
      if (node.operator === '||' || node.operator === '??') visit(node.left as AstNode);
      if (node.operator === '&&' || node.operator === '||' || node.operator === '??') visit(node.right as AstNode);
    } else {
      onLeaf(node, visit);
    }
  };
  visit(rawNode);
}

function isPluginClientPath(filePath: string): boolean {
  const posix = filePath.replace(/\\/g, '/');
  if (/(?:^|\/)packages\/(?:web|ui)\//.test(posix)) return false;
  return /(?:^|\/)packages\/plugins\/src\//.test(posix)
    ? /(?:^|\/)packages\/plugins\/src\/[^/]+\/client(?:\/|\.tsx$)/.test(posix)
    : true;
}

function jsxNameToString(name: AstNode): string {
  if (name.type === 'JSXIdentifier') return name.name as string;
  if (name.type === 'JSXMemberExpression') return `${jsxNameToString(name.object as AstNode)}.${jsxNameToString(name.property as AstNode)}`;
  return name.type === 'JSXNamespacedName' ? `${(name.namespace as AstNode).name as string}:${(name.name as AstNode).name as string}` : '';
}

function staticStringValue(node: AstNode): string | null {
  const inner = unwrapExpr(node);
  if (inner.type === 'StringLiteral') return inner.value as string;
  if (inner.type === 'TemplateLiteral' && !(inner.expressions as AstNode[]).length) {
    const val = (inner.quasis as AstNode[])[0]?.value as { cooked?: string | null; raw?: string } | undefined;
    return val?.cooked ?? val?.raw ?? '';
  }
  return null;
}

function extractExprStringValues(expr: AstNode): Array<{ text: string; line: number }> {
  const out: Array<{ text: string; line: number }> = [];
  const quasiText = (q: AstNode) => {
    const v = q.value as { cooked?: string | null; raw: string };
    return v.cooked ?? v.raw;
  };
  walkExprBranches(expr, (node, visit) => {
    if (node.type === 'StringLiteral') {
      out.push({ text: node.value as string, line: nodeLine(node) });
    } else if (node.type === 'TemplateLiteral') {
      const quasis = node.quasis as AstNode[];
      const exprs = node.expressions as AstNode[];
      const head = quasiText(quasis[0]!);
      if (!exprs.length) return void out.push({ text: head, line: nodeLine(node) });
      let synthetic = head;
      let prevAttached = head.length > 0 && !/\s$/.test(head);
      for (let i = 0; i < exprs.length; i += 1) {
        const spans = extractExprStringValues(exprs[i]!);
        const lit = quasiText(quasis[i + 1]!);
        const nextAttached = lit.length > 0 && !/^\s/.test(lit);
        const startsBound = spans.length > 0 && spans.every((v) => !v.text || /^\s/.test(v.text));
        const endsBound = spans.length > 0 && spans.every((v) => !v.text || /\s$/.test(v.text));
        for (const v of spans) {
          let text = v.text;
          if (prevAttached && text && !/^\s/.test(text)) text = TEMPLATE_EXPR_PLACEHOLDER + text;
          if (nextAttached && text && !/\s$/.test(text)) text += TEMPLATE_EXPR_PLACEHOLDER;
          out.push({ text, line: v.line });
        }
        synthetic += `${startsBound ? ' ' : ''}${TEMPLATE_EXPR_PLACEHOLDER}${endsBound ? ' ' : ''}${lit}`;
        prevAttached = lit.length > 0 ? !/\s$/.test(lit) : !endsBound;
      }
      out.push({ text: synthetic, line: nodeLine(node) });
    } else if (node.type === 'BinaryExpression' && node.operator === '+') {
      visit(node.left as AstNode);
      visit(node.right as AstNode);
    } else if (node.type === 'ArrayExpression') {
      for (const el of node.elements as Array<AstNode | null>) if (el && el.type !== 'SpreadElement') visit(el);
    } else if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
      const callee = unwrapExpr(node.callee as AstNode);
      if (callee.type === 'Identifier' && CLASS_HELPER_NAMES.has(callee.name as string)) {
        for (const arg of node.arguments as AstNode[]) {
          if (arg.type !== 'SpreadElement' && arg.type !== 'ArgumentPlaceholder') visit(arg);
        }
      } else if (CLASS_CHAIN_METHODS.has(memberPropName(callee) ?? '')) {
        visit(callee.object as AstNode);
      }
    }
  });
  return out;
}

function extractExprPositiveIntValues(expr: AstNode): number[] {
  const out: number[] = [];
  walkExprBranches(expr, (node, visit) => {
    if (node.type === 'UnaryExpression' && node.operator === '+') visit(node.argument as AstNode);
    else if (node.type === 'NumericLiteral') {
      const n = node.value as number;
      if (Number.isInteger(n) && n > 0) out.push(n);
    } else if (node.type === 'StringLiteral' || node.type === 'TemplateLiteral') {
      const trimmed = staticStringValue(node)?.trim();
      if (trimmed && POSITIVE_INT_RE.test(trimmed)) out.push(Number.parseInt(trimmed, 10));
    }
  });
  return out;
}

function findDirectStopInExpr(rawNode: AstNode): string | null {
  const node = unwrapExpr(rawNode);
  if (node.type === 'UnaryExpression' && node.operator === 'void') return findDirectStopInExpr(node.argument as AstNode);
  if (node.type === 'AssignmentExpression' && node.operator === '=') return findDirectStopInExpr(node.right as AstNode);
  if (node.type === 'SequenceExpression') {
    for (const part of node.expressions as AstNode[]) {
      const hit = findDirectStopInExpr(part);
      if (hit) return hit;
    }
  } else if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
    const m = memberPropName(unwrapExpr(node.callee as AstNode));
    if (m === 'stopPropagation' || m === 'stopImmediatePropagation') return m;
  }
  return null;
}

function findUnconditionalKeydownStop(expr: AstNode): string | null {
  const fn = unwrapExpr(expr);
  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return null;
  const body = fn.body as AstNode;
  if (body.type !== 'BlockStatement') return findDirectStopInExpr(body);
  for (const stmt of body.body as AstNode[]) {
    if (stmt.type === 'EmptyStatement') continue;
    if (stmt.type === 'IfStatement' || stmt.type === 'SwitchStatement' || stmt.type === 'ThrowStatement') return null;
    if (stmt.type === 'ReturnStatement') return stmt.argument ? findDirectStopInExpr(stmt.argument as AstNode) : null;
    const exprs =
      stmt.type === 'ExpressionStatement'
        ? [stmt.expression as AstNode]
        : stmt.type === 'VariableDeclaration'
          ? (stmt.declarations as AstNode[]).map((d) => d.init as AstNode | null).filter((x): x is AstNode => x !== null)
          : [];
    for (const e of exprs) {
      const hit = findDirectStopInExpr(e);
      if (hit) return hit;
    }
  }
  return null;
}

function matchGlobalKeydownCall(node: AstNode): { globalTarget: string; eventName: 'keydown' | 'keyup'; callLine: number } | null {
  const callee = unwrapExpr(node.callee as AstNode);
  if (memberPropName(callee) !== 'addEventListener') return null;
  const obj = unwrapExpr(callee.object as AstNode);
  const prop = memberPropName(obj);
  const outer = prop ? unwrapExpr(obj.object as AstNode) : null;
  const hitTarget =
    obj.type === 'Identifier' && (obj.name === 'window' || obj.name === 'document' || obj.name === 'globalThis')
      ? { globalTarget: obj.name as string, callLine: nodeLine(obj, nodeLine(node)) }
      : (prop === 'window' || prop === 'document') && outer?.type === 'Identifier' && outer.name === 'globalThis'
        ? { globalTarget: `globalThis.${prop}`, callLine: nodeLine(outer, nodeLine(node)) }
        : null;
  if (!hitTarget) return null;
  const firstArg = (node.arguments as AstNode[])[0];
  if (!firstArg || firstArg.type === 'SpreadElement' || firstArg.type === 'ArgumentPlaceholder') return null;
  const eventName = staticStringValue(firstArg);
  return eventName === 'keydown' || eventName === 'keyup' ? { ...hitTarget, eventName } : null;
}

const LINE_BREAK_RE = /\r\n|[\r\n\u2028\u2029]/g;
const JS_TOKEN_RE = /\r\n|[\r\n\u2028\u2029]|\\(?:\r\n|[\r\n\u2028\u2029]|u\{([0-9a-fA-F]+)\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g;
const JSX_TOKEN_RE = /\r\n|[\r\n\u2028\u2029]|&(?:#([0-9]+)|#x([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/g;

function resolveLiteralSourceLine(raw: string, cooked: string, cookedTarget: number, startLine: number, mode: 'jsx' | 'js' | 'raw'): number {
  if (mode === 'raw') return startLine + (raw.slice(0, cookedTarget).match(LINE_BREAK_RE)?.length ?? 0);
  const re = new RegExp((mode === 'js' ? JS_TOKEN_RE : JSX_TOKEN_RE).source, 'g');
  let line = startLine;
  let rawIdx = 0;
  let cookedIdx = 0;
  for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
    const tok = m[0];
    const isLineCont = mode === 'js' && tok[0] === '\\' && tok.length >= 2 && /[\r\n\u2028\u2029]/.test(tok[1]!);
    cookedIdx += m.index - rawIdx;
    if (cookedIdx > cookedTarget || (cookedIdx === cookedTarget && !isLineCont)) break;
    rawIdx = m.index + tok.length;
    if (isLineCont) line += 1;
    else if (/^[\r\n\u2028\u2029]/.test(tok)) {
      line += 1;
      cookedIdx += mode === 'jsx' && tok === '\r\n' && cooked.startsWith('\r\n', cookedIdx) ? 2 : 1;
    } else if (mode === 'js') {
      cookedIdx += m[1] !== undefined && Number.parseInt(m[1], 16) > 0xffff ? 2 : 1;
    } else if (m[1] !== undefined || m[2] !== undefined) {
      const cp = m[1] !== undefined ? Number.parseInt(m[1], 10) : Number.parseInt(m[2]!, 16);
      const decoded = cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
      cookedIdx += decoded && cooked.startsWith(decoded, cookedIdx) ? decoded.length : tok.length;
    } else {
      cookedIdx += m[3] === 'amp' || cooked[cookedIdx] !== '&' ? 1 : tok.length;
    }
  }
  return line;
}

function parseTsxAst(source: string): { program: AstNode } {
  const parser = getBabelParser();
  const options: BabelParser.ParserOptions = {
    sourceType: 'module',
    allowUndeclaredExports: true,
    plugins: ['typescript', 'jsx', 'decorators', 'decoratorAutoAccessors'],
  };
  try {
    return parser.parse(source, options) as unknown as { program: AstNode };
  } catch (err) {
    if ((err as { reasonCode?: unknown } | null)?.reasonCode === 'UnsupportedParameterDecorator') {
      const recovered = parser.parse(source, { ...options, errorRecovery: true }) as unknown as { program: AstNode; errors?: Array<{ reasonCode?: unknown }> };
      const errors = recovered.errors ?? [];
      if (errors.length > 0 && errors.every((e) => e.reasonCode === 'UnsupportedParameterDecorator')) return recovered;
      throw errors.find((e) => e.reasonCode !== 'UnsupportedParameterDecorator') ?? err;
    }
    throw err;
  }
}

export function scanPluginTsxUiHygiene(filePath: string, source: string): PluginUiHygieneViolation[] {
  if (!source.trim()) return [];
  const ast = parseTsxAst(source);
  const violations: PluginUiHygieneViolation[] = [];
  let interactiveAncestors: string[] = [];
  const checkGlobalKeydown = isPluginClientPath(filePath);
  const sourceLines = checkGlobalKeydown ? source.split(/\r?\n/) : [];
  const emit = (line: number, rule: PluginUiHygieneRule, message: string) => violations.push({ file: filePath, line, rule, message });

  const checkEmoji = (node: AstNode, cooked: string, mode: 'jsx' | 'js' | 'raw', stripQuotes: boolean): void => {
    const match = UI_EMOJI_PATTERN.exec(cooked);
    if (!match) return;
    const startLine = nodeLine(node);
    const raw =
      typeof node.start === 'number' && typeof node.end === 'number'
        ? stripQuotes
          ? source.slice(node.start + 1, Math.max(node.start + 1, node.end - 1))
          : source.slice(node.start, node.end)
        : undefined;
    const line = raw === undefined ? startLine : resolveLiteralSourceLine(raw, cooked, match.index, startLine, mode);
    emit(line, 'no-ui-emoji', `UI Emoji "${match[0]}" is forbidden (use plain text and <HelmxIcon> vector icons)`);
  };

  const checkJsxOpening = (opening: AstNode): string => {
    const tagName = jsxNameToString(opening.name as AstNode);
    const tagLine = nodeLine(opening);
    const isIntrinsic = INTRINSIC_TAG_RE.test(tagName);
    if (tagName === 'select') emit(tagLine, 'no-native-select', 'native <select> is forbidden (use @helmx/ui <Select> or <MultiSelect>)');
    if (INTERACTIVE_TAGS.has(tagName) && interactiveAncestors.length) {
      emit(tagLine, 'no-nested-interactive', `nested interactive <${tagName}> inside <${interactiveAncestors.at(-1)}> is forbidden (use sibling action slots instead)`);
    }

    let searchReported = false;
    for (const attr of opening.attributes as AstNode[]) {
      if (attr.type !== 'JSXAttribute' || (attr.name as AstNode).type !== 'JSXIdentifier' || !attr.value) continue;
      const attrName = (attr.name as AstNode).name as string;
      const attrLine = nodeLine(attr, tagLine);
      const rawVal = attr.value as AstNode;
      const val = rawVal.type === 'JSXExpressionContainer' ? (rawVal.expression as AstNode) : rawVal;
      if (val.type === 'JSXEmptyExpression') continue;

      const needsSearch = tagName === 'input' && attrName === 'type' && !searchReported;
      const needsClass = isIntrinsic && attrName === 'className';
      if (needsSearch || needsClass) {
        const values = extractExprStringValues(val);
        if (needsSearch && values.some((v) => v.text.trim().toLowerCase() === 'search')) {
          searchReported = true;
          emit(attrLine, 'no-search-input', '<input type="search"> is forbidden (use @helmx/ui <SearchBox> or <Input type="text">)');
        }
        if (needsClass) {
          const badTokens = new Set<string>();
          let firstLine = attrLine;
          for (const v of values) {
            const found = v.text
              .split(/\s+/)
              .filter((t) => t && RAW_CONTROL_CLASS_TOKEN_RE.test(t))
              .map((t) => t.replaceAll(TEMPLATE_EXPR_PLACEHOLDER, '${...}'));
            if (found.length) {
              if (!badTokens.size || v.line < firstLine) firstLine = v.line;
              for (const t of found) badTokens.add(t);
            }
          }
          if (badTokens.size) {
            emit(
              firstLine,
              'no-raw-control-class',
              `raw/legacy UI class token(s) [${[...badTokens].join(', ')}] on intrinsic <${tagName}> bypass @helmx/ui primitives (use <Button>, <IconButton>, <Input>, <Card>, <Field>, <KvGrid>, <Tabs>, <ModalDialog>, <DropdownMenu>, <Kbd>, or <TimelineRow> for timeline cards)`,
            );
          }
        }
      }
      if (attrName === 'tabIndex' || attrName === 'tabindex') {
        const pos = extractExprPositiveIntValues(val);
        if (pos.length) emit(attrLine, 'no-positive-tabindex', `positive tabIndex (${pos[0]}) is forbidden (use 0 or -1 to preserve natural DOM tab order)`);
      }
      if (attrName === 'onKeyDown') {
        const method = findUnconditionalKeydownStop(val);
        if (method) emit(attrLine, 'no-unconditional-keydown-stop', `unconditional ${method}() in onKeyDown blocks global/roving keyboard navigation (guard on specific keys or omit)`);
      }
    }
    return tagName;
  };

  const walk = (node: AstNode): void => {
    switch (node.type) {
      case 'JSXElement': {
        const opening = node.openingElement as AstNode;
        const tagName = checkJsxOpening(opening);
        const saved = interactiveAncestors;
        interactiveAncestors = [];
        for (const attr of opening.attributes as AstNode[]) walk(attr);
        interactiveAncestors = INTERACTIVE_TAGS.has(tagName) ? [...saved, tagName] : saved;
        try {
          for (const child of node.children as AstNode[]) walk(child);
        } finally {
          interactiveAncestors = saved;
        }
        return;
      }
      case 'JSXAttribute': {
        const val = node.value as AstNode | null;
        if (val) val.type === 'StringLiteral' ? checkEmoji(val, val.value as string, 'jsx', true) : walk(val);
        return;
      }
      case 'JSXText':
        return checkEmoji(node, node.value as string, 'jsx', false);
      case 'StringLiteral':
      case 'DirectiveLiteral':
        return checkEmoji(node, node.value as string, 'js', true);
      case 'TemplateElement': {
        const v = node.value as { raw: string; cooked?: string | null };
        return checkEmoji(node, v.cooked ?? v.raw, v.cooked != null ? 'js' : 'raw', false);
      }
      case 'CallExpression':
      case 'OptionalCallExpression':
        if (checkGlobalKeydown) {
          const hit = matchGlobalKeydownCall(node);
          if (
            hit &&
            !ALLOW_GLOBAL_KEYDOWN_RE.test(sourceLines[hit.callLine - 1] ?? '') &&
            !(hit.callLine >= 2 && ALLOW_GLOBAL_KEYDOWN_RE.test(sourceLines[hit.callLine - 2] ?? ''))
          ) {
            emit(
              hit.callLine,
              'no-raw-global-keydown-in-plugin',
              `raw global ${hit.globalTarget}.addEventListener('${hit.eventName}', ...) in plugin client code is forbidden (use ctx.ui.command + usePluginCommand or container-level onKeyDown)`,
            );
          }
        }
        break;
    }

    const skipSource = node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration';
    for (const key of Object.keys(node)) {
      if (AST_SKIP_KEYS.has(key) || (skipSource && key === 'source') || (node.type === 'TSExternalModuleReference' && key === 'expression')) continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) if (isAstNode(item)) walk(item);
      } else if (isAstNode(child)) walk(child);
    }
  };

  walk(ast.program);
  return violations.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-client', '.git', '.helmx']);
const toPosix = (p: string): string => p.replace(/\\/g, '/');

export function scanPluginClientDirUiHygiene(pluginDir: string, clientRoot: string): PluginUiHygieneViolation[] {
  if (!existsSync(clientRoot)) return [];
  try {
    if (!statSync(clientRoot).isDirectory()) return [];
  } catch {
    return [];
  }
  const files: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(join(dir, e.name));
      } else if (e.isFile() && (e.name.endsWith('.tsx') || e.name.endsWith('.css'))) files.push(join(dir, e.name));
    }
  };
  walk(clientRoot);
  files.sort((a, b) => toPosix(a).localeCompare(toPosix(b)));

  const violations: PluginUiHygieneViolation[] = [];
  for (const abs of files) {
    const rel = toPosix(relative(pluginDir, abs));
    const displayPath = rel && !rel.startsWith('..') ? rel : toPosix(relative(clientRoot, abs));
    const src = readFileSync(abs, 'utf8');
    violations.push(...(abs.endsWith('.tsx') ? scanPluginTsxUiHygiene(displayPath, src) : scanPluginCssUiHygiene(displayPath, src)));
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
}
