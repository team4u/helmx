/**
 * Static UI and CSS hygiene scanner shared as the single source of truth by
 * `doctorPluginDir` (external plugin `clientRoot` validation) and `scripts/check-test-hygiene.mjs`
 * (in-repo `pnpm check:hygiene`), using lazy-loaded `@babel/parser` (TSX AST) and `postcss`
 * (CSS AST) without depending on `typescript` (a dev-only dependency absent from production
 * `@helmx/kernel` / `@helmx/hub` bundles):
 *   1. `no-native-select`: native `<select>` forbidden;
 *   2. `no-search-input`: `<input type="search">` forbidden;
 *   3. `no-ui-emoji`: UI Emoji in JSX text or string/template literals (excluding comments & imports) forbidden;
 *   4. `no-raw-control-class`: raw `.btn` / `.btn-*` / `.input` / `.input-sm` and retired legacy container/modal/tab/kbd
 *      class tokens (`section-flat`, `form-grid`, `kv-list`, `tabs-bar`, `tab-btn`, the whole legacy `modal` / `modal-*`
 *      vocabulary — `modal-backdrop`, `modal-confirm`, `modal-header`, `modal-title`, `modal-body`, `modal-footer`,
 *      `modal-fullscreen` —, `dropdown-panel`, `kbd-hint`, `card`, and retired hand-assembled timeline row heads such as
 *      `trace-row`, `trace-io-toggle`, `trace-block-head`, `trace-group-summary` — render `@helmx/ui` `<TimelineRow>` instead)
 *      forbidden on intrinsic lowercase JSX elements (`<button>`,
 *      `<input>`, `<a>`, `<div>`, `<span>`, `<kbd>`, ...);
 *   5. `no-positive-tabindex`: JSX `tabIndex` with positive integer literal (`> 0`) forbidden;
 *   6. `no-nested-interactive`: direct/descendant static JSX nesting of interactive elements (`button`, `a`, `Button`, `IconButton`) forbidden;
 *   7. `no-unconditional-keydown-stop`: `onKeyDown` arrow/function expressions unconditionally calling `*.stopPropagation()` forbidden;
 *   8. `no-raw-global-keydown-in-plugin`: raw `window`/`document`/`globalThis.addEventListener('keydown'|'keyup', ...)` in plugin client code forbidden
 *      (use `ctx.ui.command` + `usePluginCommand` or container-level `onKeyDown`; narrow opt-out requires
 *      `// helmx-hygiene-allow(no-raw-global-keydown-in-plugin): <reason>` on the same or preceding line);
 *   9. `hover-media-gate`: `:hover` CSS rule outside `@media (hover: hover)` or `@media (hover: none)` forbidden;
 *  10. `focus-ring-erasure`: `:focus-visible` CSS rule erasing both `outline` and `box-shadow` without explicit focus border/ring or stylesheet delegation forbidden;
 *  11. `ellipsis-vertical-clip`: single-line `text-overflow: ellipsis` CSS rule using vertical clipping (`overflow: hidden`, `overflow-x: hidden`, `overflow-y: hidden/clip`), omitting `min-width` with `overflow-x: clip`, or setting tight unitless/em `line-height < 1.35` forbidden.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import type * as BabelParser from '@babel/parser';
import type PostcssNamespace from 'postcss';
import type { AnyNode, Rule } from 'postcss';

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

function getBabelParser(): typeof BabelParser {
  cachedBabelParser ??= requireFromPkg('@babel/parser') as typeof BabelParser;
  return cachedBabelParser;
}

function getPostcss(): typeof PostcssNamespace {
  cachedPostcss ??= requireFromPkg('postcss') as typeof PostcssNamespace;
  return cachedPostcss;
}

const UI_EMOJI_PATTERN =
  /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2764}])/u;

// Bare `modal` / `modal-*` is SDK-reserved (legacy Dialog/AlertDialog vocabulary superseded by ModalDialog);
// domain classes must carry their own prefix (e.g. `preview-modal-body`, `mermaid-modal-header`).
const RAW_CONTROL_CLASS_TOKEN_RE =
  /^(?:btn(?:-[a-z0-9_-]+)?|input(?:-sm)?|section-flat|form-grid|kv-list|tabs-bar|tab-btn|modal(?:-[a-z0-9_-]+)?|dropdown-panel|kbd-hint|card|trace-row(?:-left|-right|-chevron|-link|-error)?|trace-entry(?:-error)?|trace-tool-name|trace-tool-summary|trace-io-toggle(?:-open)?|trace-block(?:-head|-view)?|trace-group-summary(?:-multi|-error)?|trace-group-(?:leading|title|badge|badge-error|meta))$/;
const TEMPLATE_EXPR_PLACEHOLDER = '___expr___';

// ---------------------------------------------------------------------------
// CSS :hover media gate and :focus-visible focus-ring erasure (PostCSS AST)
// ---------------------------------------------------------------------------

const HOVER_FEATURE_RE = /\(\s*hover\s*:\s*(hover|none)\s*\)/g;
const CSS_STRING_RE = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
const ZERO_LENGTH_RE = /^0(?:[a-z%]+)?$/i;
const BORDER_PROP_RE = /^border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?$/;
const FOCUS_TOKEN_RE = /--(?:border-focus|accent|focus-ring-soft)\b/;
const UNITLESS_OR_EM_RE = /^(\d+(?:\.\d+)?)(?:em)?$/i;
const MIN_SINGLE_LINE_ELLIPSIS_LINE_HEIGHT = 1.35;

function stripImportant(value: string): string {
  return value.replace(/\s*!important\s*$/i, '').trim();
}

function checkEllipsisVerticalClip(
  filePath: string,
  line: number,
  selector: string,
  rule: Rule,
  violations: PluginUiHygieneViolation[],
): void {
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
    const cleanVal = stripImportant(child.value);
    if (prop === '' || cleanVal === '') continue;
    const valLower = cleanVal.toLowerCase();

    if (prop === 'text-overflow') {
      hasEllipsis = /\bellipsis\b/.test(valLower);
    } else if (prop === '-webkit-line-clamp' || prop === 'line-clamp') {
      hasLineClamp = valLower !== 'none' && valLower !== '0';
    } else if (prop === 'overflow') {
      hasOverflowDecl = true;
      const parts = valLower.split(/\s+/).filter(Boolean);
      if (parts.length === 1) {
        overflowX = parts[0];
        overflowY = parts[0];
      } else if (parts.length >= 2) {
        overflowX = parts[0];
        overflowY = parts[1];
      }
    } else if (prop === 'overflow-x' || prop === 'overflow-inline') {
      hasOverflowDecl = true;
      overflowX = valLower;
    } else if (prop === 'overflow-y' || prop === 'overflow-block') {
      hasOverflowDecl = true;
      overflowY = valLower;
    } else if (prop === 'min-width' || prop === 'min-inline-size') {
      hasMinWidth = true;
    } else if (prop === 'line-height') {
      const m = UNITLESS_OR_EM_RE.exec(valLower);
      if (m) {
        const numeric = Number.parseFloat(m[1]!);
        if (Number.isFinite(numeric) && numeric < MIN_SINGLE_LINE_ELLIPSIS_LINE_HEIGHT) {
          tightLineHeight = cleanVal;
        } else {
          tightLineHeight = undefined;
        }
      } else {
        tightLineHeight = undefined;
      }
    }
  }

  if (!hasEllipsis || hasLineClamp) return;

  const shortSel = normalizeSelector(selector).slice(0, 120);
  if (hasOverflowDecl) {
    const clipsVertically = overflowY !== undefined && overflowY !== 'visible';
    const invalidX = overflowX !== undefined && overflowX !== 'clip';
    if (clipsVertically || invalidX) {
      violations.push({
        file: filePath,
        line,
        rule: 'ellipsis-vertical-clip',
        message: `single-line text-overflow: ellipsis must clip horizontally only with "overflow-x: clip" and "min-width: 0" (never "overflow: hidden", "overflow-x: hidden", or "overflow-y: hidden") so ascenders/descenders are not clipped: ${shortSel}`,
      });
    } else if (overflowX === 'clip' && !hasMinWidth) {
      violations.push({
        file: filePath,
        line,
        rule: 'ellipsis-vertical-clip',
        message: `single-line text-overflow: ellipsis with "overflow-x: clip" must declare "min-width" (e.g. "min-width: 0") so flex/grid items can shrink: ${shortSel}`,
      });
    }
  }

  if (tightLineHeight !== undefined) {
    violations.push({
      file: filePath,
      line,
      rule: 'ellipsis-vertical-clip',
      message: `single-line text-overflow: ellipsis must not set tight line-height (${tightLineHeight} < ${MIN_SINGLE_LINE_ELLIPSIS_LINE_HEIGHT}); use >= ${MIN_SINGLE_LINE_ELLIPSIS_LINE_HEIGHT} or normal: ${shortSel}`,
    });
  }
}

function hoverMediaGate(params: string, splitComma: (value: string) => string[]): 'hover' | 'none' | null {
  const branches = splitComma(params).filter((b) => b !== '');
  if (branches.length === 0) return null;
  const kinds = branches.map((branch) => {
    if (/^not\b/i.test(branch)) return null;
    const features = Array.from(branch.matchAll(HOVER_FEATURE_RE), (m) => m[1]);
    if (features.includes('hover')) return 'hover';
    if (features.includes('none')) return 'none';
    return null;
  });
  if (kinds.every((kind) => kind === 'hover')) return 'hover';
  if (kinds.every((kind) => kind === 'none')) return 'none';
  return null;
}

function stripNotPseudo(selector: string): string {
  // Blank quoted strings first so attribute selectors like `[data-x="a:hover"]` never match pseudo-classes.
  let rest = selector.replace(CSS_STRING_RE, ' ');
  let prev: string;
  do {
    prev = rest;
    rest = rest.replace(/:not\([^()]*\)/g, '');
  } while (rest !== prev);
  return rest;
}

function selectorHasHover(selector: string): boolean {
  return /:hover\b/.test(stripNotPseudo(selector));
}

function selectorHasFocusVisible(selector: string): boolean {
  return /:focus-visible\b/.test(stripNotPseudo(selector));
}

function normalizeSelector(selector: string): string {
  return selector.replace(/\s+/g, ' ').trim();
}

function extractHasInnerSelectors(selector: string, splitComma: (value: string) => string[]): string[] {
  const results: string[] = [];
  const lower = selector.toLowerCase();
  let idx = 0;
  while (idx < lower.length) {
    const pos = lower.indexOf(':has(', idx);
    if (pos === -1) break;
    let depth = 0;
    let end = -1;
    for (let j = pos + 4; j < selector.length; j += 1) {
      if (selector[j] === '(') depth += 1;
      else if (selector[j] === ')') {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) break;
    const inner = selector.slice(pos + 5, end);
    for (const part of splitComma(inner)) {
      const cleaned = normalizeSelector(part.replace(/^[>+~]\s*/, ''));
      if (cleaned !== '') results.push(cleaned);
    }
    idx = end + 1;
  }
  return results;
}

interface CssDeclarationInfo {
  erasesOutline: boolean;
  erasesBoxShadow: boolean;
  hasExplicitFocusIndicator: boolean;
  hasAnyFocusRing: boolean;
  hasVisualBar: boolean;
}

function analyzeRuleDeclarations(rule: Rule): CssDeclarationInfo {
  let erasesOutline = false;
  let erasesBoxShadow = false;
  let hasOutlineIndicator = false;
  let hasBoxShadowIndicator = false;
  let hasExplicitBorder = false;
  let hasFocusToken = false;
  let hasVisualBar = false;

  for (const child of rule.nodes) {
    if (child.type !== 'decl') continue;
    const prop = child.prop.trim().toLowerCase();
    const rawVal = child.value.trim();
    if (prop === '' || rawVal === '') continue;
    const valLower = rawVal.toLowerCase();

    if (FOCUS_TOKEN_RE.test(rawVal)) {
      hasFocusToken = true;
      hasVisualBar = true;
    }

    if (prop === 'outline' || prop === 'outline-style' || prop === 'outline-width') {
      const erases =
        (prop === 'outline' && (valLower === 'none' || ZERO_LENGTH_RE.test(valLower))) ||
        (prop === 'outline-style' && valLower === 'none') ||
        (prop === 'outline-width' && ZERO_LENGTH_RE.test(valLower));
      if (erases) {
        erasesOutline = true;
        hasOutlineIndicator = false;
      } else {
        erasesOutline = false;
        hasOutlineIndicator = true;
        hasVisualBar = true;
      }
    } else if (prop === 'box-shadow') {
      if (valLower === 'none') {
        erasesBoxShadow = true;
        hasBoxShadowIndicator = false;
      } else {
        erasesBoxShadow = false;
        hasBoxShadowIndicator = true;
        hasVisualBar = true;
      }
    } else if (BORDER_PROP_RE.test(prop)) {
      if (valLower !== 'none' && valLower !== 'transparent' && !ZERO_LENGTH_RE.test(valLower)) {
        hasExplicitBorder = true;
        hasVisualBar = true;
      }
    } else if (prop === 'opacity') {
      if (!ZERO_LENGTH_RE.test(valLower)) {
        hasVisualBar = true;
      }
    } else if (prop === 'background' || prop === 'background-color') {
      if (valLower !== 'none' && valLower !== 'transparent') {
        hasVisualBar = true;
      }
    }
  }

  return {
    erasesOutline,
    erasesBoxShadow,
    hasExplicitFocusIndicator: hasExplicitBorder || hasFocusToken,
    hasAnyFocusRing: hasExplicitBorder || hasFocusToken || hasOutlineIndicator || hasBoxShadowIndicator,
    hasVisualBar,
  };
}

export function scanPluginCssUiHygiene(filePath: string, css: string): PluginUiHygieneViolation[] {
  if (css.trim() === '') return [];
  const postcss = getPostcss();
  const splitComma = (value: string): string[] => postcss.list.comma(value);
  const root = postcss.parse(css, { from: filePath });

  const violations: PluginUiHygieneViolation[] = [];
  const analyzed: Array<{ line: number; selector: string; selectors: string[]; info: CssDeclarationInfo }> = [];

  root.walkRules((rule) => {
    let inKeyframes = false;
    let hasHoverGate = false;
    let parent: AnyNode | undefined = rule.parent as AnyNode | undefined;
    while (parent !== undefined && parent.type !== 'root') {
      if (parent.type === 'atrule') {
        const nameLower = parent.name.toLowerCase();
        if (nameLower.endsWith('keyframes')) inKeyframes = true;
        else if (nameLower === 'media' && hoverMediaGate(parent.params, splitComma) !== null) hasHoverGate = true;
      }
      parent = parent.parent as AnyNode | undefined;
    }
    if (inKeyframes) return;

    const line = rule.source?.start?.line ?? 1;
    const selector = rule.selector;
    if (selector !== '' && selectorHasHover(selector) && !hasHoverGate) {
      violations.push({
        file: filePath,
        line,
        rule: 'hover-media-gate',
        message: `":hover" rule must sit inside @media (hover: hover) or @media (hover: none): ${normalizeSelector(selector).slice(0, 120)}`,
      });
    }
    if (selector !== '') {
      checkEllipsisVerticalClip(filePath, line, selector, rule, violations);
    }

    analyzed.push({
      line,
      selector,
      selectors: rule.selectors,
      info: analyzeRuleDeclarations(rule),
    });
  });

  const delegatedHas = new Set<string>();
  const delegatedPseudo = new Set<string>();

  for (const rule of analyzed) {
    if (rule.info.hasAnyFocusRing) {
      for (const sel of rule.selectors) {
        for (const inner of extractHasInnerSelectors(sel, splitComma)) {
          if (selectorHasFocusVisible(inner)) delegatedHas.add(inner);
        }
      }
    }
    if (rule.info.hasVisualBar) {
      for (const sel of rule.selectors) {
        const match = /^([\s\S]*?:focus-visible)\s*::?(?:after|before)\b/i.exec(sel);
        if (match && selectorHasFocusVisible(match[1]!)) {
          delegatedPseudo.add(normalizeSelector(match[1]!));
        }
      }
    }
  }

  for (const rule of analyzed) {
    if (!rule.info.erasesOutline || !rule.info.erasesBoxShadow || rule.info.hasExplicitFocusIndicator) {
      continue;
    }
    const focusVisibleBranches = rule.selectors.filter((sel) => selectorHasFocusVisible(sel));
    if (focusVisibleBranches.length === 0) continue;

    const allDelegated = focusVisibleBranches.every((branch) => {
      const norm = normalizeSelector(branch);
      return delegatedHas.has(norm) || delegatedPseudo.has(norm);
    });
    if (allDelegated) continue;

    violations.push({
      file: filePath,
      line: rule.line,
      rule: 'focus-ring-erasure',
      message: `":focus-visible" rule erases both outline and box-shadow without an explicit focus border/ring (border-color, border, --border-focus, --accent, or --focus-ring-soft): ${normalizeSelector(rule.selector).slice(0, 120)}`,
    });
  }

  violations.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return violations;
}

// ---------------------------------------------------------------------------
// TSX UI hygiene scanner (@babel/parser AST, 8 rules)
// ---------------------------------------------------------------------------

interface SourceLoc {
  start: { line: number; column: number };
  end: { line: number; column: number };
}

interface AstNode {
  type: string;
  loc?: SourceLoc | null;
  [key: string]: unknown;
}

const AST_SKIP_KEYS = new Set([
  'type',
  'loc',
  'start',
  'end',
  'extra',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'comments',
  'tokens',
  'errors',
]);

const CLASS_HELPER_NAMES = new Set(['clsx', 'cx', 'cn', 'joinClass', 'joinClasses', 'classNames']);
const CLASS_CHAIN_METHODS = new Set(['join', 'filter', 'trim']);
const INTERACTIVE_ELEMENT_TAGS = new Set(['button', 'a', 'Button', 'IconButton']);
const POSITIVE_INT_STRING_RE = /^\+?[1-9]\d*$/;
const INTRINSIC_TAG_RE = /^[a-z][a-z0-9-]*$/;
const ALLOW_GLOBAL_KEYDOWN_RE =
  /(?:\/\/\s*helmx-hygiene-allow\(no-raw-global-keydown-in-plugin\)\s*:\s*\S|\/\*\s*helmx-hygiene-allow\(no-raw-global-keydown-in-plugin\)\s*:\s*(?!\*\/)\S)/;

function isAstNode(value: unknown): value is AstNode {
  return value !== null && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string';
}

function nodeLine(node: AstNode | null | undefined, fallback = 1): number {
  return node?.loc?.start.line ?? fallback;
}

function unwrapExpr(node: AstNode): AstNode {
  let cur = node;
  while (
    cur.type === 'ParenthesizedExpression' ||
    cur.type === 'TSAsExpression' ||
    cur.type === 'TSSatisfiesExpression' ||
    cur.type === 'TSNonNullExpression' ||
    cur.type === 'TSTypeAssertion'
  ) {
    cur = cur.expression as AstNode;
  }
  return cur;
}

function isPluginClientPath(filePath: string): boolean {
  const posix = filePath.replace(/\\/g, '/');
  if (posix.startsWith('packages/web/') || posix.includes('/packages/web/')) return false;
  if (posix.startsWith('packages/ui/') || posix.includes('/packages/ui/')) return false;
  if (posix.startsWith('packages/plugins/src/') || posix.includes('/packages/plugins/src/')) {
    return /(?:^|\/)packages\/plugins\/src\/[^/]+\/client(?:\/|\.tsx$)/.test(posix);
  }
  return true;
}

function hasGlobalKeydownOptOut(sourceLines: readonly string[], line: number): boolean {
  const cur = sourceLines[line - 1] ?? '';
  if (ALLOW_GLOBAL_KEYDOWN_RE.test(cur)) return true;
  const prev = line >= 2 ? (sourceLines[line - 2] ?? '') : '';
  return ALLOW_GLOBAL_KEYDOWN_RE.test(prev);
}

function jsxNameToString(name: AstNode): string {
  if (name.type === 'JSXIdentifier') return name.name as string;
  if (name.type === 'JSXMemberExpression') {
    return `${jsxNameToString(name.object as AstNode)}.${jsxNameToString(name.property as AstNode)}`;
  }
  if (name.type === 'JSXNamespacedName') {
    return `${(name.namespace as AstNode).name as string}:${(name.name as AstNode).name as string}`;
  }
  return '';
}

function staticStringValue(node: AstNode): string | null {
  const inner = unwrapExpr(node);
  if (inner.type === 'StringLiteral') return inner.value as string;
  if (inner.type === 'TemplateLiteral') {
    const exprs = inner.expressions as AstNode[];
    if (exprs.length === 0) {
      const quasi = (inner.quasis as AstNode[])[0];
      const val = quasi?.value as { cooked?: string | null; raw?: string } | undefined;
      return val?.cooked ?? val?.raw ?? '';
    }
  }
  return null;
}

function findRawControlTokens(classText: string): string[] {
  const matched: string[] = [];
  for (const rawToken of classText.split(/\s+/)) {
    if (!rawToken) continue;
    if (RAW_CONTROL_CLASS_TOKEN_RE.test(rawToken)) {
      matched.push(rawToken.replaceAll(TEMPLATE_EXPR_PLACEHOLDER, '${...}'));
    }
  }
  return matched;
}

/** Extracts statically reachable string values from a JSX attribute expression, skipping ternary tests and comparisons. */
function extractExprStringValues(expr: AstNode): Array<{ text: string; line: number }> {
  const out: Array<{ text: string; line: number }> = [];

  const collect = (rawNode: AstNode): void => {
    const node = unwrapExpr(rawNode);
    switch (node.type) {
      case 'StringLiteral':
        out.push({ text: node.value as string, line: nodeLine(node) });
        return;

      case 'TemplateLiteral': {
        const quasis = node.quasis as AstNode[];
        const expressions = node.expressions as AstNode[];
        const quasiText = (q: AstNode): string => {
          const val = q.value as { cooked?: string | null; raw: string };
          return val.cooked ?? val.raw;
        };
        const headText = quasiText(quasis[0]!);
        if (expressions.length === 0) {
          out.push({ text: headText, line: nodeLine(node) });
          return;
        }
        let synthetic = headText;
        let prevEndsAttached = headText.length > 0 && !/\s$/.test(headText);
        for (let idx = 0; idx < expressions.length; idx += 1) {
          const spanValues = extractExprStringValues(expressions[idx]!);
          const literalText = quasiText(quasis[idx + 1]!);
          const nextStartsAttached = literalText.length > 0 && !/^\s/.test(literalText);
          const startsWithBoundary =
            spanValues.length > 0 && spanValues.every((v) => v.text === '' || /^\s/.test(v.text));
          const endsWithBoundary =
            spanValues.length > 0 && spanValues.every((v) => v.text === '' || /\s$/.test(v.text));

          for (const v of spanValues) {
            let text = v.text;
            if (prevEndsAttached && text !== '' && !/^\s/.test(text)) {
              text = TEMPLATE_EXPR_PLACEHOLDER + text;
            }
            if (nextStartsAttached && text !== '' && !/\s$/.test(text)) {
              text = text + TEMPLATE_EXPR_PLACEHOLDER;
            }
            out.push({ text, line: v.line });
          }

          synthetic +=
            (startsWithBoundary ? ' ' : '') +
            TEMPLATE_EXPR_PLACEHOLDER +
            (endsWithBoundary ? ' ' : '') +
            literalText;

          prevEndsAttached = literalText.length > 0 ? !/\s$/.test(literalText) : !endsWithBoundary;
        }
        out.push({ text: synthetic, line: nodeLine(node) });
        return;
      }

      case 'ConditionalExpression':
        collect(node.consequent as AstNode);
        collect(node.alternate as AstNode);
        return;

      case 'LogicalExpression':
        if (node.operator === '&&') {
          collect(node.right as AstNode);
        } else if (node.operator === '||' || node.operator === '??') {
          collect(node.left as AstNode);
          collect(node.right as AstNode);
        }
        return;

      case 'BinaryExpression':
        if (node.operator === '+') {
          collect(node.left as AstNode);
          collect(node.right as AstNode);
        }
        return;

      case 'ArrayExpression':
        for (const elem of node.elements as Array<AstNode | null>) {
          if (elem !== null && elem.type !== 'SpreadElement') collect(elem);
        }
        return;

      case 'CallExpression':
      case 'OptionalCallExpression': {
        const callee = unwrapExpr(node.callee as AstNode);
        if (callee.type === 'Identifier' && CLASS_HELPER_NAMES.has(callee.name as string)) {
          for (const arg of node.arguments as AstNode[]) {
            if (arg.type !== 'SpreadElement' && arg.type !== 'ArgumentPlaceholder') collect(arg);
          }
          return;
        }
        if (
          (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') &&
          !callee.computed &&
          (callee.property as AstNode).type === 'Identifier' &&
          CLASS_CHAIN_METHODS.has((callee.property as AstNode).name as string)
        ) {
          collect(callee.object as AstNode);
        }
        return;
      }
    }
  };

  collect(expr);
  return out;
}

/** Extracts statically reachable positive integer literals from a JSX `tabIndex={...}` expression. */
function extractExprPositiveIntValues(expr: AstNode): number[] {
  const out: number[] = [];

  const collect = (rawNode: AstNode): void => {
    const node = unwrapExpr(rawNode);
    switch (node.type) {
      case 'UnaryExpression':
        if (node.operator === '+') collect(node.argument as AstNode);
        return;
      case 'NumericLiteral': {
        const num = node.value as number;
        if (Number.isInteger(num) && num > 0) out.push(num);
        return;
      }
      case 'StringLiteral':
      case 'TemplateLiteral': {
        const str = staticStringValue(node);
        if (str !== null) {
          const trimmed = str.trim();
          if (POSITIVE_INT_STRING_RE.test(trimmed)) out.push(Number.parseInt(trimmed, 10));
        }
        return;
      }
      case 'ConditionalExpression':
        collect(node.consequent as AstNode);
        collect(node.alternate as AstNode);
        return;
      case 'LogicalExpression':
        if (node.operator === '&&') {
          collect(node.right as AstNode);
        } else if (node.operator === '||' || node.operator === '??') {
          collect(node.left as AstNode);
          collect(node.right as AstNode);
        }
        return;
    }
  };

  collect(expr);
  return out;
}

function findDirectStopInExpr(rawNode: AstNode): string | null {
  const node = unwrapExpr(rawNode);
  if (node.type === 'UnaryExpression' && node.operator === 'void') {
    return findDirectStopInExpr(node.argument as AstNode);
  }
  if (node.type === 'SequenceExpression') {
    for (const part of node.expressions as AstNode[]) {
      const hit = findDirectStopInExpr(part);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (node.type === 'AssignmentExpression' && node.operator === '=') {
    return findDirectStopInExpr(node.right as AstNode);
  }
  if (node.type === 'ConditionalExpression' || node.type === 'LogicalExpression') {
    return null;
  }
  if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
    const callee = unwrapExpr(node.callee as AstNode);
    if (
      (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') &&
      !callee.computed &&
      (callee.property as AstNode).type === 'Identifier'
    ) {
      const method = (callee.property as AstNode).name as string;
      if (method === 'stopPropagation' || method === 'stopImmediatePropagation') return method;
    }
  }
  return null;
}

/** Detects unconditional `*.stopPropagation()` inside an `onKeyDown` arrow/function expression. */
function findUnconditionalKeydownStop(expr: AstNode): string | null {
  const fn = unwrapExpr(expr);
  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return null;
  const body = fn.body as AstNode;
  if (body.type !== 'BlockStatement') return findDirectStopInExpr(body);

  for (const stmt of body.body as AstNode[]) {
    if (stmt.type === 'EmptyStatement') continue;
    if (stmt.type === 'IfStatement' || stmt.type === 'SwitchStatement' || stmt.type === 'ThrowStatement') {
      return null;
    }
    if (stmt.type === 'ReturnStatement') {
      return stmt.argument ? findDirectStopInExpr(stmt.argument as AstNode) : null;
    }
    if (stmt.type === 'ExpressionStatement') {
      const hit = findDirectStopInExpr(stmt.expression as AstNode);
      if (hit !== null) return hit;
    }
    if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations as AstNode[]) {
        if (decl.init) {
          const hit = findDirectStopInExpr(decl.init as AstNode);
          if (hit !== null) return hit;
        }
      }
    }
  }
  return null;
}

function matchGlobalKeydownCall(
  node: AstNode,
): { globalTarget: string; eventName: 'keydown' | 'keyup'; callLine: number } | null {
  const callee = unwrapExpr(node.callee as AstNode);
  if (
    (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') ||
    callee.computed ||
    (callee.property as AstNode).type !== 'Identifier' ||
    (callee.property as AstNode).name !== 'addEventListener'
  ) {
    return null;
  }

  const obj = unwrapExpr(callee.object as AstNode);
  let globalTarget: string | null = null;
  let callLine = nodeLine(node);

  if (obj.type === 'Identifier') {
    const name = obj.name as string;
    if (name === 'window' || name === 'document' || name === 'globalThis') {
      globalTarget = name;
      callLine = nodeLine(obj, callLine);
    }
  } else if (
    (obj.type === 'MemberExpression' || obj.type === 'OptionalMemberExpression') &&
    !obj.computed &&
    (obj.property as AstNode).type === 'Identifier'
  ) {
    const propName = (obj.property as AstNode).name as string;
    const outer = unwrapExpr(obj.object as AstNode);
    if (
      (propName === 'window' || propName === 'document') &&
      outer.type === 'Identifier' &&
      outer.name === 'globalThis'
    ) {
      globalTarget = `globalThis.${propName}`;
      callLine = nodeLine(outer, callLine);
    }
  }
  if (globalTarget === null) return null;

  const firstArg = (node.arguments as AstNode[])[0];
  if (!firstArg || firstArg.type === 'SpreadElement' || firstArg.type === 'ArgumentPlaceholder') return null;
  const eventName = staticStringValue(firstArg);
  if (eventName !== 'keydown' && eventName !== 'keyup') return null;

  return { globalTarget, eventName, callLine };
}

const JSX_ENTITY_RE = /^&(?:#([0-9]+)|#x([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/;
const UNICODE_CODE_POINT_ESCAPE_RE = /^\\u\{([0-9a-fA-F]+)\}/;
const UNICODE_BMP_ESCAPE_RE = /^\\u[0-9a-fA-F]{4}/;
const HEX_ESCAPE_RE = /^\\x[0-9a-fA-F]{2}/;

function isLineTerminator(ch: string | undefined): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function consumeLineContinuation(raw: string, rawIdx: number): number {
  if (raw[rawIdx] !== '\\') return 0;
  const next = raw[rawIdx + 1];
  if (next === '\r' && raw[rawIdx + 2] === '\n') return 3;
  if (isLineTerminator(next)) return 2;
  return 0;
}

function countSourceLinesBefore(raw: string, offset: number): number {
  let lines = 0;
  for (let k = 0; k < offset && k < raw.length; k += 1) {
    const ch = raw[k]!;
    if (ch === '\r') {
      lines += 1;
      if (raw[k + 1] === '\n') k += 1;
    } else if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
      lines += 1;
    }
  }
  return lines;
}

/** Maps a decoded UTF-16 offset in JSXText / JSX attribute string back to its physical source line. */
function resolveJsxSourceLine(raw: string, cooked: string, cookedTarget: number, startLine: number): number {
  let line = startLine;
  let rawIdx = 0;
  let cookedIdx = 0;
  while (rawIdx < raw.length && cookedIdx < cookedTarget) {
    const ch = raw[rawIdx]!;
    if (ch === '\r') {
      line += 1;
      if (raw[rawIdx + 1] === '\n') {
        rawIdx += 2;
        cookedIdx += cooked[cookedIdx] === '\r' && cooked[cookedIdx + 1] === '\n' ? 2 : 1;
      } else {
        rawIdx += 1;
        cookedIdx += 1;
      }
      continue;
    }
    if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
      line += 1;
      rawIdx += 1;
      cookedIdx += 1;
      continue;
    }
    if (ch === '&') {
      const m = JSX_ENTITY_RE.exec(raw.slice(rawIdx));
      if (m) {
        const entity = m[0];
        if (m[1] !== undefined || m[2] !== undefined) {
          const cp = m[1] !== undefined ? Number.parseInt(m[1], 10) : Number.parseInt(m[2]!, 16);
          if (cp <= 0x10ffff) {
            const decoded = String.fromCodePoint(cp);
            if (cooked.startsWith(decoded, cookedIdx)) {
              rawIdx += entity.length;
              cookedIdx += decoded.length;
              continue;
            }
          }
        } else if (m[3] === 'amp') {
          rawIdx += entity.length;
          cookedIdx += 1;
          continue;
        } else if (cooked[cookedIdx] !== '&') {
          // Every decoded XHTML named entity in @babel/parser (other than &amp;) maps to 1 UTF-16 code unit.
          rawIdx += entity.length;
          cookedIdx += 1;
          continue;
        } else {
          rawIdx += entity.length;
          cookedIdx += entity.length;
          continue;
        }
      }
    }
    rawIdx += 1;
    cookedIdx += 1;
  }
  return line;
}

/** Maps a decoded UTF-16 offset in a JS string/template literal back to its physical source line. */
function resolveJsEscapeSourceLine(raw: string, cookedTarget: number, startLine: number): number {
  let line = startLine;
  let rawIdx = 0;
  let cookedIdx = 0;
  while (rawIdx < raw.length && cookedIdx < cookedTarget) {
    const ch = raw[rawIdx]!;
    if (ch === '\r') {
      line += 1;
      rawIdx += raw[rawIdx + 1] === '\n' ? 2 : 1;
      cookedIdx += 1;
      continue;
    }
    if (ch === '\n' || ch === '\u2028' || ch === '\u2029') {
      line += 1;
      rawIdx += 1;
      cookedIdx += 1;
      continue;
    }
    if (ch === '\\' && rawIdx + 1 < raw.length) {
      const cont = consumeLineContinuation(raw, rawIdx);
      if (cont > 0) {
        line += 1;
        rawIdx += cont;
        continue;
      }
      const rest = raw.slice(rawIdx);
      const cpMatch = UNICODE_CODE_POINT_ESCAPE_RE.exec(rest);
      if (cpMatch) {
        const cp = Number.parseInt(cpMatch[1]!, 16);
        rawIdx += cpMatch[0].length;
        cookedIdx += cp > 0xffff ? 2 : 1;
        continue;
      }
      if (UNICODE_BMP_ESCAPE_RE.test(rest)) {
        rawIdx += 6;
        cookedIdx += 1;
        continue;
      }
      if (HEX_ESCAPE_RE.test(rest)) {
        rawIdx += 4;
        cookedIdx += 1;
        continue;
      }
      rawIdx += 2;
      cookedIdx += 1;
      continue;
    }
    rawIdx += 1;
    cookedIdx += 1;
  }
  // Advance past any zero-width line continuations immediately preceding the matched character.
  while (rawIdx < raw.length) {
    const cont = consumeLineContinuation(raw, rawIdx);
    if (cont === 0) break;
    line += 1;
    rawIdx += cont;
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
    // External plugins with `tsconfig.json` `experimentalDecorators: true` may combine parameter decorators
    // with `export @dec class` (accepted by esbuild). Re-parse with `errorRecovery: true` ONLY when every
    // diagnostic is `UnsupportedParameterDecorator`; any other syntax error still throws explicitly.
    if ((err as { reasonCode?: unknown } | null)?.reasonCode === 'UnsupportedParameterDecorator') {
      const recovered = parser.parse(source, { ...options, errorRecovery: true }) as unknown as {
        program: AstNode;
        errors?: Array<{ reasonCode?: unknown }>;
      };
      const errors = recovered.errors ?? [];
      if (errors.length > 0 && errors.every((e) => e.reasonCode === 'UnsupportedParameterDecorator')) {
        return recovered;
      }
      throw errors.find((e) => e.reasonCode !== 'UnsupportedParameterDecorator') ?? err;
    }
    throw err;
  }
}

export function scanPluginTsxUiHygiene(filePath: string, source: string): PluginUiHygieneViolation[] {
  if (source.trim() === '') return [];
  const ast = parseTsxAst(source);

  const violations: PluginUiHygieneViolation[] = [];
  let interactiveAncestors: string[] = [];
  const checkGlobalKeydown = isPluginClientPath(filePath);
  const sourceLines = checkGlobalKeydown ? source.split(/\r?\n/) : [];

  const emitEmoji = (emoji: string, line: number): void => {
    violations.push({
      file: filePath,
      line,
      rule: 'no-ui-emoji',
      message: `UI Emoji "${emoji}" is forbidden (use plain text and <HelmxIcon> vector icons)`,
    });
  };

  const checkEmojiInNode = (
    node: AstNode,
    cooked: string,
    mode: 'jsx' | 'js' | 'raw',
    stripQuotes: boolean,
  ): void => {
    const match = UI_EMOJI_PATTERN.exec(cooked);
    if (!match) return;
    const startLine = nodeLine(node);
    const start = node.start;
    const end = node.end;
    const raw =
      typeof start === 'number' && typeof end === 'number'
        ? stripQuotes
          ? source.slice(start + 1, Math.max(start + 1, end - 1))
          : source.slice(start, end)
        : undefined;
    if (raw === undefined) {
      emitEmoji(match[0], startLine);
      return;
    }
    const line =
      mode === 'jsx'
        ? resolveJsxSourceLine(raw, cooked, match.index, startLine)
        : mode === 'js'
          ? resolveJsEscapeSourceLine(raw, match.index, startLine)
          : startLine + countSourceLinesBefore(raw, match.index);
    emitEmoji(match[0], line);
  };

  const checkJsxOpening = (opening: AstNode): string => {
    const tagName = jsxNameToString(opening.name as AstNode);
    const tagLine = nodeLine(opening);
    const isIntrinsic = INTRINSIC_TAG_RE.test(tagName);

    if (tagName === 'select') {
      violations.push({
        file: filePath,
        line: tagLine,
        rule: 'no-native-select',
        message: 'native <select> is forbidden (use @helmx/ui <Select> or <MultiSelect>)',
      });
    }

    if (INTERACTIVE_ELEMENT_TAGS.has(tagName) && interactiveAncestors.length > 0) {
      violations.push({
        file: filePath,
        line: tagLine,
        rule: 'no-nested-interactive',
        message: `nested interactive <${tagName}> inside <${interactiveAncestors[interactiveAncestors.length - 1]}> is forbidden (use sibling action slots instead)`,
      });
    }

    let searchTypeReported = false;
    for (const attr of opening.attributes as AstNode[]) {
      if (attr.type !== 'JSXAttribute') continue;
      const attrNameNode = attr.name as AstNode;
      if (attrNameNode.type !== 'JSXIdentifier') continue;
      const attrName = attrNameNode.name as string;
      const attrLine = nodeLine(attr, tagLine);
      const val = attr.value as AstNode | null;
      if (!val) continue;

      const valueNode = val.type === 'JSXExpressionContainer' ? (val.expression as AstNode) : val;
      if (valueNode.type === 'JSXEmptyExpression') continue;

      const needsSearch = tagName === 'input' && attrName === 'type' && !searchTypeReported;
      const needsClass = isIntrinsic && attrName === 'className';
      if (needsSearch || needsClass) {
        const values = extractExprStringValues(valueNode);
        if (needsSearch && values.some((v) => v.text.trim().toLowerCase() === 'search')) {
          searchTypeReported = true;
          violations.push({
            file: filePath,
            line: attrLine,
            rule: 'no-search-input',
            message: '<input type="search"> is forbidden (use @helmx/ui <SearchBox> or <Input type="text">)',
          });
        }
        if (needsClass) {
          const badTokens = new Set<string>();
          let firstLine = attrLine;
          for (const value of values) {
            const found = findRawControlTokens(value.text);
            if (found.length > 0) {
              if (badTokens.size === 0 || value.line < firstLine) firstLine = value.line;
              for (const token of found) badTokens.add(token);
            }
          }
          if (badTokens.size > 0) {
            violations.push({
              file: filePath,
              line: firstLine,
              rule: 'no-raw-control-class',
              message: `raw/legacy UI class token(s) [${[...badTokens].join(', ')}] on intrinsic <${tagName}> bypass @helmx/ui primitives (use <Button>, <IconButton>, <Input>, <Card>, <Field>, <KvGrid>, <Tabs>, <ModalDialog>, <DropdownMenu>, <Kbd>, or <TimelineRow> for timeline cards)`,
            });
          }
        }
      }
      if (attrName === 'tabIndex' || attrName === 'tabindex') {
        const positives = extractExprPositiveIntValues(valueNode);
        if (positives.length > 0) {
          violations.push({
            file: filePath,
            line: attrLine,
            rule: 'no-positive-tabindex',
            message: `positive tabIndex (${positives[0]}) is forbidden (use 0 or -1 to preserve natural DOM tab order)`,
          });
        }
      }
      if (attrName === 'onKeyDown') {
        const method = findUnconditionalKeydownStop(valueNode);
        if (method !== null) {
          violations.push({
            file: filePath,
            line: attrLine,
            rule: 'no-unconditional-keydown-stop',
            message: `unconditional ${method}() in onKeyDown blocks global/roving keyboard navigation (guard on specific keys or omit)`,
          });
        }
      }
    }

    return tagName;
  };

  const walk = (node: AstNode): void => {
    switch (node.type) {
      case 'JSXElement': {
        const opening = node.openingElement as AstNode;
        const tagName = checkJsxOpening(opening);
        const savedAncestors = interactiveAncestors;
        // Props (e.g. `tooltip={<a ...>}` or `actions={<Button>}`) render as sibling slots/portals, not DOM children.
        interactiveAncestors = [];
        for (const attr of opening.attributes as AstNode[]) walk(attr);
        interactiveAncestors = INTERACTIVE_ELEMENT_TAGS.has(tagName) ? [...savedAncestors, tagName] : savedAncestors;
        try {
          for (const child of node.children as AstNode[]) walk(child);
        } finally {
          interactiveAncestors = savedAncestors;
        }
        return;
      }

      case 'JSXAttribute': {
        const val = node.value as AstNode | null;
        if (val !== null) {
          if (val.type === 'StringLiteral') {
            checkEmojiInNode(val, val.value as string, 'jsx', true);
          } else {
            walk(val);
          }
        }
        return;
      }

      case 'JSXText': {
        checkEmojiInNode(node, node.value as string, 'jsx', false);
        return;
      }

      case 'StringLiteral':
      case 'DirectiveLiteral': {
        checkEmojiInNode(node, node.value as string, 'js', true);
        return;
      }

      case 'TemplateElement': {
        const val = node.value as { raw: string; cooked?: string | null };
        if (val.cooked !== null && val.cooked !== undefined) {
          checkEmojiInNode(node, val.cooked, 'js', false);
        } else {
          checkEmojiInNode(node, val.raw, 'raw', false);
        }
        return;
      }

      case 'CallExpression':
      case 'OptionalCallExpression':
        if (checkGlobalKeydown) {
          const hit = matchGlobalKeydownCall(node);
          if (hit !== null && !hasGlobalKeydownOptOut(sourceLines, hit.callLine)) {
            violations.push({
              file: filePath,
              line: hit.callLine,
              rule: 'no-raw-global-keydown-in-plugin',
              message: `raw global ${hit.globalTarget}.addEventListener('${hit.eventName}', ...) in plugin client code is forbidden (use ctx.ui.command + usePluginCommand or container-level onKeyDown)`,
            });
          }
        }
        break;
    }

    const skipModuleSource =
      node.type === 'ImportDeclaration' ||
      node.type === 'ExportNamedDeclaration' ||
      node.type === 'ExportAllDeclaration';
    const skipExternalModuleExpr = node.type === 'TSExternalModuleReference';

    for (const key of Object.keys(node)) {
      if (AST_SKIP_KEYS.has(key)) continue;
      if (skipModuleSource && key === 'source') continue;
      if (skipExternalModuleExpr && key === 'expression') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isAstNode(item)) walk(item);
        }
      } else if (isAstNode(child)) {
        walk(child);
      }
    }
  };

  walk(ast.program);
  violations.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return violations;
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-client', '.git', '.helmx']);

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Recursively scans an external plugin's `clientRoot` for TSX UI hygiene and CSS `:hover` gate violations.
 * Skips symlinks and build/dependency folders (`node_modules`, `dist`, `dist-client`, `.git`, `.helmx`).
 */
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
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name));
      } else if (entry.isFile() && (entry.name.endsWith('.tsx') || entry.name.endsWith('.css'))) {
        files.push(join(dir, entry.name));
      }
    }
  };
  walk(clientRoot);
  files.sort((a, b) => toPosix(a).localeCompare(toPosix(b)));

  const violations: PluginUiHygieneViolation[] = [];
  for (const abs of files) {
    const rel = toPosix(relative(pluginDir, abs));
    const displayPath = rel !== '' && !rel.startsWith('..') ? rel : toPosix(relative(clientRoot, abs));
    const source = readFileSync(abs, 'utf8');
    if (abs.endsWith('.tsx')) {
      violations.push(...scanPluginTsxUiHygiene(displayPath, source));
    } else if (abs.endsWith('.css')) {
      violations.push(...scanPluginCssUiHygiene(displayPath, source));
    }
  }

  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return violations;
}
