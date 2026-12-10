/**
 * Zero-dependency static UI and CSS hygiene scanner for external plugin `clientRoot`
 * validation inside `doctorPluginDir`.
 *
 * Mirrors the exact 10 rules enforced in-repo by `scripts/lib/ui-hygiene.mjs` and
 * `scripts/lib/css-hygiene.mjs` without depending on `typescript` (which is a dev-only
 * dependency and absent from production `@helmx/kernel` / `@helmx/hub` bundles):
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
 *  10. `focus-ring-erasure`: `:focus-visible` CSS rule erasing both `outline` and `box-shadow` without explicit focus border/ring or stylesheet delegation forbidden.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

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
  | 'focus-ring-erasure';

export interface PluginUiHygieneViolation {
  file: string;
  line: number;
  rule: PluginUiHygieneRule;
  message: string;
}

const UI_EMOJI_PATTERN =
  /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2764}])/u;

// Bare `modal` / `modal-*` is SDK-reserved (legacy Dialog/AlertDialog vocabulary superseded by ModalDialog);
// domain classes must carry their own prefix (e.g. `preview-modal-body`, `mermaid-modal-header`). Mirrors scripts/lib/ui-hygiene.mjs.
const RAW_CONTROL_CLASS_TOKEN_RE =
  /^(?:btn(?:-[a-z0-9_-]+)?|input(?:-sm)?|section-flat|form-grid|kv-list|tabs-bar|tab-btn|modal(?:-[a-z0-9_-]+)?|dropdown-panel|kbd-hint|card|trace-row(?:-left|-right|-chevron|-link|-error)?|trace-entry(?:-error)?|trace-tool-name|trace-tool-summary|trace-io-toggle(?:-open)?|trace-block(?:-head|-view)?|trace-group-summary(?:-multi|-error)?|trace-group-(?:leading|title|badge|badge-error|meta))$/;
const TEMPLATE_EXPR_PLACEHOLDER = '___expr___';

// ---------------------------------------------------------------------------
// CSS :hover media gate (mirrors scripts/lib/css-hygiene.mjs)
// ---------------------------------------------------------------------------

const HOVER_FEATURE_RE = /\(\s*hover\s*:\s*(hover|none)\s*\)/g;
const MEDIA_NAME_RE = /^@([a-zA-Z-]+)/;

function splitMediaBranches(params: string): string[] {
  const branches: string[] = [];
  let current = '';
  let depth = 0;
  for (const ch of params) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      branches.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  branches.push(current);
  return branches.map((b) => b.trim()).filter((b) => b !== '');
}

function hoverMediaGate(params: string): 'hover' | 'none' | null {
  const branches = splitMediaBranches(params);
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
  let rest = selector;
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

function splitSelectorList(selector: string): string[] {
  const parts: string[] = [];
  let current = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  for (const ch of selector) {
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const trimmed = current.trim();
      if (trimmed !== '') parts.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const trimmed = current.trim();
  if (trimmed !== '') parts.push(trimmed);
  return parts;
}

function normalizeSelector(selector: string): string {
  return selector.replace(/\s+/g, ' ').trim();
}

function extractHasInnerSelectors(selector: string): string[] {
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
    for (const part of splitSelectorList(inner)) {
      const cleaned = normalizeSelector(part.replace(/^[>+~]\s*/, ''));
      if (cleaned !== '') results.push(cleaned);
    }
    idx = end + 1;
  }
  return results;
}

const ZERO_LENGTH_RE = /^0(?:[a-z%]+)?$/i;
const BORDER_PROP_RE = /^border(?:-(?:top|right|bottom|left|inline|block)(?:-(?:start|end))?)?(?:-color)?$/;
const FOCUS_TOKEN_RE = /--(?:border-focus|accent|focus-ring-soft)\b/;

interface CssDeclarationInfo {
  erasesOutline: boolean;
  erasesBoxShadow: boolean;
  hasExplicitFocusIndicator: boolean;
  hasAnyFocusRing: boolean;
  hasVisualBar: boolean;
}

function analyzeCssDeclarations(declarations: string): CssDeclarationInfo {
  let erasesOutline = false;
  let erasesBoxShadow = false;
  let hasOutlineIndicator = false;
  let hasBoxShadowIndicator = false;
  let hasExplicitBorder = false;
  let hasFocusToken = false;
  let hasVisualBar = false;

  for (const rawDecl of declarations.split(';')) {
    const colonIdx = rawDecl.indexOf(':');
    if (colonIdx === -1) continue;
    const prop = rawDecl.slice(0, colonIdx).trim().toLowerCase();
    const rawVal = rawDecl.slice(colonIdx + 1).trim();
    if (prop === '' || rawVal === '') continue;
    const val = rawVal.replace(/\s*!important\s*$/i, '').trim();
    const valLower = val.toLowerCase();

    if (FOCUS_TOKEN_RE.test(rawVal)) {
      hasFocusToken = true;
      hasVisualBar = true;
    }

    if (prop === 'outline') {
      if (valLower === 'none' || ZERO_LENGTH_RE.test(valLower)) {
        erasesOutline = true;
        hasOutlineIndicator = false;
      } else {
        erasesOutline = false;
        hasOutlineIndicator = true;
        hasVisualBar = true;
      }
    } else if (prop === 'outline-style') {
      if (valLower === 'none') {
        erasesOutline = true;
        hasOutlineIndicator = false;
      } else {
        erasesOutline = false;
        hasOutlineIndicator = true;
        hasVisualBar = true;
      }
    } else if (prop === 'outline-width') {
      if (ZERO_LENGTH_RE.test(valLower)) {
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

function blankCssCommentsAndStrings(css: string): string {
  return css.replace(
    /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
    (match) => match.replace(/[^\n]/g, ' '),
  );
}

export function scanPluginCssUiHygiene(filePath: string, css: string): PluginUiHygieneViolation[] {
  const text = blankCssCommentsAndStrings(css);
  const violations: PluginUiHygieneViolation[] = [];
  const styleRules: Array<{ line: number; selector: string; declarations: string }> = [];
  const stack: Array<{
    kind: 'at-rule' | 'style';
    hoverGate: null | 'hover' | 'none';
    keyframes: boolean;
    selector: string;
    selectorLine: number;
    declarations: string;
  }> = [];
  let prelude = '';
  let preludeLine = 1;
  let line = 1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '\n') line += 1;
    if (ch === '{') {
      const head = prelude.trim();
      const inKeyframes = stack.some((f) => f.keyframes);
      if (head.startsWith('@')) {
        const name = MEDIA_NAME_RE.exec(head);
        const kind = name ? name[1]!.toLowerCase() : '';
        stack.push({
          kind: 'at-rule',
          hoverGate: kind === 'media' ? hoverMediaGate(head.slice(name![0].length)) : null,
          keyframes: inKeyframes || kind.endsWith('keyframes'),
          selector: '',
          selectorLine: preludeLine,
          declarations: '',
        });
      } else {
        if (head !== '' && selectorHasHover(head) && !stack.some((f) => f.hoverGate || f.keyframes)) {
          const selector = head.replace(/\s+/g, ' ').slice(0, 120);
          violations.push({
            file: filePath,
            line: preludeLine,
            rule: 'hover-media-gate',
            message: `":hover" rule must sit inside @media (hover: hover) or @media (hover: none): ${selector}`,
          });
        }
        stack.push({
          kind: 'style',
          hoverGate: null,
          keyframes: inKeyframes,
          selector: head,
          selectorLine: preludeLine,
          declarations: '',
        });
      }
      prelude = '';
      continue;
    }
    if (ch === '}') {
      const frame = stack.pop();
      if (frame && frame.kind === 'style' && !frame.keyframes) {
        if (prelude.trim() !== '') frame.declarations += prelude;
        if (frame.selector !== '') {
          styleRules.push({
            line: frame.selectorLine,
            selector: frame.selector,
            declarations: frame.declarations,
          });
        }
      }
      prelude = '';
      continue;
    }
    if (ch === ';') {
      const top = stack[stack.length - 1];
      if (top && top.kind === 'style' && !top.keyframes) {
        top.declarations += `${prelude};`;
      }
      prelude = '';
      continue;
    }
    if (prelude.trim() === '') preludeLine = line;
    prelude += ch;
  }

  const analyzed = styleRules.map((rule) => ({
    ...rule,
    selectors: splitSelectorList(rule.selector),
    info: analyzeCssDeclarations(rule.declarations),
  }));

  const delegatedHas = new Set<string>();
  const delegatedPseudo = new Set<string>();

  for (const rule of analyzed) {
    if (rule.info.hasAnyFocusRing) {
      for (const sel of rule.selectors) {
        for (const inner of extractHasInnerSelectors(sel)) {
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
// Zero-dependency TSX UI hygiene scanner (4 rules)
// ---------------------------------------------------------------------------

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'else',
  'do',
  'new',
  'instanceof',
]);

const JSX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'else',
  'yield',
  'await',
  'default',
  'export',
]);

const REGEX_PREFIX_PUNCT = new Set([
  '=',
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '!',
  '?',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '=>',
]);

const JSX_PREFIX_PUNCT = new Set([
  '=',
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '!',
  '?',
  '&',
  '|',
  '=>',
  '...',
  '+',
]);

const CLASS_HELPER_NAMES = new Set(['clsx', 'cx', 'cn', 'joinClass', 'joinClasses', 'classNames']);
const INTERACTIVE_ELEMENT_TAGS = new Set(['button', 'a', 'Button', 'IconButton']);
const POSITIVE_INT_STRING_RE = /^\+?[1-9]\d*$/;
const ALLOW_GLOBAL_KEYDOWN_RE =
  /(?:\/\/\s*helmx-hygiene-allow\(no-raw-global-keydown-in-plugin\)\s*:\s*\S|\/\*\s*helmx-hygiene-allow\(no-raw-global-keydown-in-plugin\)\s*:\s*(?!\*\/)\S)/;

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

interface ExprMiniToken {
  kind: 'string' | 'template' | 'number' | 'ident' | 'punct';
  value: string;
  line: number;
}

function tokenizeJsExpr(exprSource: string, baseLine: number): ExprMiniToken[] {
  const tokens: ExprMiniToken[] = [];
  let i = 0;
  let line = baseLine;
  const len = exprSource.length;

  while (i < len) {
    const ch = exprSource[i]!;
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch <= ' ') {
      i += 1;
      continue;
    }
    if (ch === '/' && exprSource[i + 1] === '/') {
      i += 2;
      while (i < len && exprSource[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && exprSource[i + 1] === '*') {
      i += 2;
      while (i < len && !(exprSource[i] === '*' && exprSource[i + 1] === '/')) {
        if (exprSource[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const startLine = line;
      const quote = ch;
      i += 1;
      let val = '';
      while (i < len && exprSource[i] !== quote) {
        if (exprSource[i] === '\\' && i + 1 < len) {
          const next = exprSource[i + 1]!;
          if (next === '\n') line += 1;
          val += next;
          i += 2;
          continue;
        }
        if (exprSource[i] === '\n') line += 1;
        val += exprSource[i]!;
        i += 1;
      }
      i += 1;
      tokens.push({ kind: 'string', value: val, line: startLine });
      continue;
    }
    if (ch === '`') {
      const startLine = line;
      i += 1;
      let val = '';
      let hasSpan = false;
      while (i < len && exprSource[i] !== '`') {
        if (exprSource[i] === '\\' && i + 1 < len) {
          const next = exprSource[i + 1]!;
          if (next === '\n') line += 1;
          val += next;
          i += 2;
          continue;
        }
        if (exprSource[i] === '$' && exprSource[i + 1] === '{') {
          hasSpan = true;
          i += 2;
          let depth = 1;
          while (i < len && depth > 0) {
            const c = exprSource[i]!;
            if (c === '\n') line += 1;
            else if (c === '{') depth += 1;
            else if (c === '}') depth -= 1;
            i += 1;
          }
          continue;
        }
        if (exprSource[i] === '\n') line += 1;
        val += exprSource[i]!;
        i += 1;
      }
      i += 1;
      tokens.push({ kind: hasSpan ? 'template' : 'string', value: val, line: startLine });
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len && isIdentPart(exprSource[i]!)) i += 1;
      tokens.push({ kind: 'ident', value: exprSource.slice(start, i), line: startLine });
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len && /[0-9a-zA-Z_.]/.test(exprSource[i]!)) i += 1;
      tokens.push({ kind: 'number', value: exprSource.slice(start, i), line: startLine });
      continue;
    }
    const three = exprSource.slice(i, i + 3);
    if (three === '===' || three === '!==' || three === '...') {
      tokens.push({ kind: 'punct', value: three, line });
      i += 3;
      continue;
    }
    const two = exprSource.slice(i, i + 2);
    if (
      two === '&&' ||
      two === '||' ||
      two === '??' ||
      two === '==' ||
      two === '!=' ||
      two === '<=' ||
      two === '>=' ||
      two === '=>' ||
      (two === '?.' && !(exprSource[i + 2] !== undefined && exprSource[i + 2]! >= '0' && exprSource[i + 2]! <= '9'))
    ) {
      tokens.push({ kind: 'punct', value: two, line });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch, line });
    i += 1;
  }
  return tokens;
}

function unwrapTokenRange(tokens: readonly ExprMiniToken[], start: number, end: number): [number, number] {
  let s = start;
  let e = end;
  while (s < e) {
    let changed = false;
    while (s < e && tokens[s]!.value === '(' && tokens[e - 1]!.value === ')') {
      let depth = 0;
      let wrapsAll = true;
      for (let k = s; k < e - 1; k += 1) {
        const v = tokens[k]!.value;
        if (v === '(' || v === '[' || v === '{') depth += 1;
        else if (v === ')' || v === ']' || v === '}') depth -= 1;
        if (depth === 0) {
          wrapsAll = false;
          break;
        }
      }
      if (!wrapsAll) break;
      s += 1;
      e -= 1;
      changed = true;
    }
    let depth = 0;
    for (let k = s; k < e; k += 1) {
      const t = tokens[k]!;
      if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
      else if (t.value === ')' || t.value === ']' || t.value === '}') depth -= 1;
      else if (depth === 0 && t.kind === 'ident' && (t.value === 'as' || t.value === 'satisfies')) {
        e = k;
        changed = true;
        break;
      }
    }
    while (s < e && tokens[e - 1]!.value === '!') {
      e -= 1;
      changed = true;
    }
    if (!changed) break;
  }
  return [s, e];
}

/** Extract statically reachable positive integer literals from a JSX `tabIndex={...}` expression. */
function extractExprPositiveIntValues(exprSource: string, baseLine: number): number[] {
  const tokens = tokenizeJsExpr(exprSource, baseLine);
  const out: number[] = [];

  const collect = (start: number, end: number): void => {
    const [s, e] = unwrapTokenRange(tokens, start, end);
    if (s >= e) return;

    if (tokens[s]!.value === '+' && s + 1 < e) {
      collect(s + 1, e);
      return;
    }

    if (e - s === 1) {
      const t = tokens[s]!;
      if (t.kind === 'number') {
        const num = Number(t.value.replace(/_/g, ''));
        if (Number.isInteger(num) && num > 0) out.push(num);
      } else if (t.kind === 'string') {
        const trimmed = t.value.trim();
        if (POSITIVE_INT_STRING_RE.test(trimmed)) out.push(Number.parseInt(trimmed, 10));
      }
      return;
    }

    // Ternary `cond ? a : b`
    {
      let depth = 0;
      let qIdx = -1;
      let ternaryNest = 0;
      let colonIdx = -1;
      for (let k = s; k < e; k += 1) {
        const v = tokens[k]!.value;
        if (v === '(' || v === '[' || v === '{') depth += 1;
        else if (v === ')' || v === ']' || v === '}') depth -= 1;
        else if (depth === 0) {
          if (v === '?') {
            if (qIdx === -1) qIdx = k;
            else ternaryNest += 1;
          } else if (v === ':' && qIdx !== -1) {
            if (ternaryNest === 0) {
              colonIdx = k;
              break;
            }
            ternaryNest -= 1;
          }
        }
      }
      if (qIdx !== -1 && colonIdx !== -1) {
        collect(qIdx + 1, colonIdx);
        collect(colonIdx + 1, e);
        return;
      }
    }

    // Logical / comparison operators
    {
      let depth = 0;
      let splitIdx = -1;
      let splitOp = '';
      for (let k = s; k < e; k += 1) {
        const v = tokens[k]!.value;
        if (v === '(' || v === '[' || v === '{') depth += 1;
        else if (v === ')' || v === ']' || v === '}') depth -= 1;
        else if (depth === 0) {
          if (v === '||' || v === '??') {
            splitIdx = k;
            splitOp = v;
            break;
          }
          if (v === '&&' && splitIdx === -1) {
            splitIdx = k;
            splitOp = v;
          } else if (
            (v === '===' || v === '!==' || v === '==' || v === '!=' || v === '<' || v === '>' || v === '<=' || v === '>=') &&
            splitIdx === -1
          ) {
            splitIdx = k;
            splitOp = 'cmp';
          }
        }
      }
      if (splitIdx !== -1) {
        if (splitOp === 'cmp') return;
        if (splitOp === '&&') collect(splitIdx + 1, e);
        else {
          collect(s, splitIdx);
          collect(splitIdx + 1, e);
        }
      }
    }
  };

  collect(0, tokens.length);
  return out;
}

const CONDITIONAL_EXPR_OPS = new Set(['&&', '||', '??', '?']);
const CONTINUATION_PREV_OPS = new Set(['&&', '||', '??', '?', ':', ',', '=', '+', '-', '*', '/', '%', '.', '?.', '(']);
const CONTINUATION_NEXT_OPS = new Set(['&&', '||', '??', '?', ':', '.', '?.', '(']);

function findDirectStopInExprRange(tokens: readonly ExprMiniToken[], start: number, end: number): string | null {
  const [s, e] = unwrapTokenRange(tokens, start, end);
  if (s >= e) return null;

  // Handle `void <expr>`
  if (tokens[s]!.kind === 'ident' && tokens[s]!.value === 'void' && s + 1 < e) {
    return findDirectStopInExprRange(tokens, s + 1, e);
  }

  // Split top-level comma operator
  {
    let depth = 0;
    let segStart = s;
    let hasComma = false;
    for (let k = s; k < e; k += 1) {
      const v = tokens[k]!.value;
      if (v === '(' || v === '[' || v === '{') depth += 1;
      else if (v === ')' || v === ']' || v === '}') depth -= 1;
      else if (depth === 0 && v === ',') {
        hasComma = true;
        const hit = findDirectStopInExprRange(tokens, segStart, k);
        if (hit) return hit;
        segStart = k + 1;
      }
    }
    if (hasComma) return findDirectStopInExprRange(tokens, segStart, e);
  }

  // Reject any expression guarded by top-level `&&`, `||`, `??`, `?`
  {
    let depth = 0;
    for (let k = s; k < e; k += 1) {
      const v = tokens[k]!.value;
      if (v === '(' || v === '[' || v === '{') depth += 1;
      else if (v === ')' || v === ']' || v === '}') depth -= 1;
      else if (depth === 0 && CONDITIONAL_EXPR_OPS.has(v)) {
        return null;
      }
    }
  }

  // Match `<receiver>.stopPropagation(...)` or `<receiver>?.stopImmediatePropagation(...)`
  if (tokens[e - 1]!.value === ')') {
    let depth = 0;
    let openParen = -1;
    for (let k = e - 1; k >= s; k -= 1) {
      const v = tokens[k]!.value;
      if (v === ')' || v === ']' || v === '}') depth += 1;
      else if (v === '(' || v === '[' || v === '{') {
        depth -= 1;
        if (depth === 0) {
          openParen = k;
          break;
        }
      }
    }
    if (openParen >= s + 2) {
      const propTok = tokens[openParen - 1]!;
      const dotTok = tokens[openParen - 2]!;
      if (
        propTok.kind === 'ident' &&
        (propTok.value === 'stopPropagation' || propTok.value === 'stopImmediatePropagation') &&
        (dotTok.value === '.' || dotTok.value === '?.')
      ) {
        return propTok.value;
      }
    }
  }

  return null;
}

/** Detect unconditional `*.stopPropagation()` inside an `onKeyDown` arrow/function expression. */
function findUnconditionalKeydownStopInExpr(exprSource: string, baseLine: number): string | null {
  const tokens = tokenizeJsExpr(exprSource, baseLine);
  const [s, e] = unwrapTokenRange(tokens, 0, tokens.length);
  if (s >= e) return null;

  let bodyStart = -1;
  let bodyEnd = e;

  let cursor = s;
  if (tokens[cursor]!.kind === 'ident' && tokens[cursor]!.value === 'async') {
    cursor += 1;
  }
  if (cursor >= e) return null;

  if (tokens[cursor]!.kind === 'ident' && tokens[cursor]!.value === 'function') {
    // Function expression: `function [name](...) [: Ret] { ... }`
    let depth = 0;
    for (let k = cursor + 1; k < e; k += 1) {
      const v = tokens[k]!.value;
      if (v === '(' || v === '[') depth += 1;
      else if (v === ')' || v === ']') depth -= 1;
      else if (v === '{' && depth === 0) {
        bodyStart = k;
        break;
      }
    }
  } else {
    // Arrow function: find first top-level `=>`
    let depth = 0;
    for (let k = cursor; k < e; k += 1) {
      const v = tokens[k]!.value;
      if (v === '(' || v === '[' || v === '{') depth += 1;
      else if (v === ')' || v === ']' || v === '}') depth -= 1;
      else if (depth === 0 && v === '=>') {
        bodyStart = k + 1;
        break;
      }
    }
  }

  if (bodyStart === -1 || bodyStart >= bodyEnd) return null;

  // Block body `{ ... }`
  if (tokens[bodyStart]!.value === '{' && tokens[bodyEnd - 1]!.value === '}') {
    const bStart = bodyStart + 1;
    const bEnd = bodyEnd - 1;
    let depth = 0;
    let stmtStart = bStart;

    const checkStatement = (stStart: number, stEnd: number): { hit: string | null; stop: boolean } => {
      if (stStart >= stEnd) return { hit: null, stop: false };
      const first = tokens[stStart]!;
      if (first.kind === 'ident') {
        if (first.value === 'if' || first.value === 'switch' || first.value === 'throw') {
          return { hit: null, stop: true };
        }
        if (first.value === 'return') {
          const hit = findDirectStopInExprRange(tokens, stStart + 1, stEnd);
          return { hit, stop: true };
        }
      }
      const hit = findDirectStopInExprRange(tokens, stStart, stEnd);
      return { hit, stop: hit !== null };
    };

    for (let k = bStart; k < bEnd; k += 1) {
      const tok = tokens[k]!;
      const v = tok.value;
      if (depth === 0 && k > stmtStart) {
        const prev = tokens[k - 1]!;
        if (
          tok.line > prev.line &&
          !CONTINUATION_PREV_OPS.has(prev.value) &&
          !CONTINUATION_NEXT_OPS.has(v)
        ) {
          const res = checkStatement(stmtStart, k);
          if (res.hit) return res.hit;
          if (res.stop) return null;
          stmtStart = k;
        }
      }
      if (v === '(' || v === '[' || v === '{') depth += 1;
      else if (v === ')' || v === ']' || v === '}') depth -= 1;
      else if (depth === 0 && v === ';') {
        const res = checkStatement(stmtStart, k);
        if (res.hit) return res.hit;
        if (res.stop) return null;
        stmtStart = k + 1;
      }
    }

    const tail = checkStatement(stmtStart, bEnd);
    return tail.hit;
  }

  // Expression body
  return findDirectStopInExprRange(tokens, bodyStart, bodyEnd);
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isTagNamePart(ch: string): boolean {
  return isIdentPart(ch) || ch === '-' || ch === '.' || ch === ':';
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

/**
 * Extracts statically reachable string values from an attribute JS expression slice
 * (`{ ... }` body), skipping ternary conditions and comparison operands.
 */
function extractExprStringValues(exprSource: string, baseLine: number): Array<{ text: string; line: number }> {
  interface MiniToken {
    kind: 'string' | 'template' | 'ident' | 'punct' | 'other';
    value: string;
    line: number;
    templateHead?: string;
    templateSpans?: Array<{ expr: string; line: number; literal: string }>;
  }

  const tokens: MiniToken[] = [];
  let i = 0;
  let line = baseLine;
  const len = exprSource.length;

  while (i < len) {
    const ch = exprSource[i]!;
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch <= ' ') {
      i += 1;
      continue;
    }
    if (ch === '/' && exprSource[i + 1] === '/') {
      i += 2;
      while (i < len && exprSource[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && exprSource[i + 1] === '*') {
      i += 2;
      while (i < len && !(exprSource[i] === '*' && exprSource[i + 1] === '/')) {
        if (exprSource[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const startLine = line;
      const quote = ch;
      i += 1;
      let val = '';
      while (i < len && exprSource[i] !== quote) {
        if (exprSource[i] === '\\' && i + 1 < len) {
          const next = exprSource[i + 1]!;
          if (next === '\n') line += 1;
          val += next;
          i += 2;
          continue;
        }
        if (exprSource[i] === '\n') line += 1;
        val += exprSource[i]!;
        i += 1;
      }
      i += 1;
      tokens.push({ kind: 'string', value: val, line: startLine });
      continue;
    }
    if (ch === '`') {
      const startLine = line;
      i += 1;
      let chunk = '';
      let head: string | null = null;
      const spans: Array<{ expr: string; line: number; literal: string }> = [];
      let pendingExpr: { expr: string; line: number } | null = null;
      while (i < len && exprSource[i] !== '`') {
        if (exprSource[i] === '\\' && i + 1 < len) {
          const next = exprSource[i + 1]!;
          if (next === '\n') line += 1;
          chunk += next;
          i += 2;
          continue;
        }
        if (exprSource[i] === '$' && exprSource[i + 1] === '{') {
          if (head === null) head = chunk;
          else if (pendingExpr !== null) spans.push({ ...pendingExpr, literal: chunk });
          chunk = '';
          i += 2;
          const exprStart = i;
          const exprStartLine = line;
          let depth = 1;
          while (i < len && depth > 0) {
            const c = exprSource[i]!;
            if (c === '\n') line += 1;
            else if (c === '\'' || c === '"' || c === '`') {
              const q = c;
              i += 1;
              while (i < len && exprSource[i] !== q) {
                if (exprSource[i] === '\\') i += 1;
                else if (exprSource[i] === '\n') line += 1;
                i += 1;
              }
            } else if (c === '{') depth += 1;
            else if (c === '}') depth -= 1;
            i += 1;
          }
          pendingExpr = { expr: exprSource.slice(exprStart, Math.max(exprStart, i - 1)), line: exprStartLine };
          continue;
        }
        if (exprSource[i] === '\n') line += 1;
        chunk += exprSource[i]!;
        i += 1;
      }
      if (head === null) head = chunk;
      else if (pendingExpr !== null) spans.push({ ...pendingExpr, literal: chunk });
      i += 1;
      tokens.push({ kind: 'template', value: head, line: startLine, templateHead: head, templateSpans: spans });
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len && isIdentPart(exprSource[i]!)) i += 1;
      tokens.push({ kind: 'ident', value: exprSource.slice(start, i), line: startLine });
      continue;
    }
    // Multi-char operators
    const three = exprSource.slice(i, i + 3);
    if (three === '===' || three === '!==' || three === '...') {
      tokens.push({ kind: 'punct', value: three, line });
      i += 3;
      continue;
    }
    const two = exprSource.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '??' || two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '=>') {
      tokens.push({ kind: 'punct', value: two, line });
      i += 2;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch, line });
    i += 1;
  }

  const out: Array<{ text: string; line: number }> = [];

  const collectRange = (start: number, end: number): void => {
    // Trim outer parens and TS assertions (`as ...`, `satisfies ...`, `!`)
    let s = start;
    let e = end;
    while (s < e && tokens[s]!.value === '(' && tokens[e - 1]!.value === ')') {
      let depth = 0;
      let wrapsAll = true;
      for (let k = s; k < e - 1; k += 1) {
        const v = tokens[k]!.value;
        if (v === '(' || v === '[' || v === '{') depth += 1;
        else if (v === ')' || v === ']' || v === '}') depth -= 1;
        if (depth === 0) {
          wrapsAll = false;
          break;
        }
      }
      if (!wrapsAll) break;
      s += 1;
      e -= 1;
    }
    if (s >= e) return;

    // Strip trailing `as ...` / `satisfies ...` at depth 0
    {
      let depth = 0;
      for (let k = s; k < e; k += 1) {
        const t = tokens[k]!;
        if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
        else if (t.value === ')' || t.value === ']' || t.value === '}') depth -= 1;
        else if (depth === 0 && t.kind === 'ident' && (t.value === 'as' || t.value === 'satisfies')) {
          e = k;
          break;
        }
      }
    }
    while (s < e && tokens[e - 1]!.value === '!') e -= 1;
    if (s >= e) return;

    // 1. Single string or template literal
    if (e - s === 1) {
      const t = tokens[s]!;
      if (t.kind === 'string') {
        out.push({ text: t.value, line: t.line });
      } else if (t.kind === 'template') {
        const headText = t.templateHead ?? t.value;
        const spans = t.templateSpans ?? [];
        if (spans.length === 0) {
          out.push({ text: headText, line: t.line });
        } else {
          let synthetic = headText;
          let prevEndsAttached = headText.length > 0 && !/\s$/.test(headText);
          for (const span of spans) {
            const spanValues = extractExprStringValues(span.expr, span.line);
            const literalText = span.literal;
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
          out.push({ text: synthetic, line: t.line });
        }
      }
      return;
    }

    // 2. Top-level ternary `cond ? a : b` -> skip cond, recurse on `a` and `b`
    {
      let depth = 0;
      let qIdx = -1;
      let ternaryNest = 0;
      let colonIdx = -1;
      for (let k = s; k < e; k += 1) {
        const v = tokens[k]!.value;
        if (v === '(' || v === '[' || v === '{') depth += 1;
        else if (v === ')' || v === ']' || v === '}') depth -= 1;
        else if (depth === 0) {
          if (v === '?') {
            if (qIdx === -1) qIdx = k;
            else ternaryNest += 1;
          } else if (v === ':' && qIdx !== -1) {
            if (ternaryNest === 0) {
              colonIdx = k;
              break;
            }
            ternaryNest -= 1;
          }
        }
      }
      if (qIdx !== -1 && colonIdx !== -1) {
        collectRange(qIdx + 1, colonIdx);
        collectRange(colonIdx + 1, e);
        return;
      }
    }

    // 3. Top-level logical / concat operators (`||`, `??`, `&&`, `+`) and comparisons (stop)
    {
      let depth = 0;
      let splitIdx = -1;
      let splitOp = '';
      for (let k = s; k < e; k += 1) {
        const v = tokens[k]!.value;
        if (v === '(' || v === '[' || v === '{') depth += 1;
        else if (v === ')' || v === ']' || v === '}') depth -= 1;
        else if (depth === 0) {
          if (v === '||' || v === '??') {
            splitIdx = k;
            splitOp = v;
            break;
          }
          if (v === '&&' && splitIdx === -1) {
            splitIdx = k;
            splitOp = v;
          } else if (v === '+' && splitIdx === -1) {
            splitIdx = k;
            splitOp = v;
          } else if (v === '===' || v === '!==' || v === '==' || v === '!=' || v === '<' || v === '>' || v === '<=' || v === '>=') {
            if (splitIdx === -1) {
              splitIdx = k;
              splitOp = 'cmp';
            }
          }
        }
      }
      if (splitIdx !== -1) {
        if (splitOp === 'cmp') return;
        if (splitOp === '&&') {
          collectRange(splitIdx + 1, e);
        } else {
          collectRange(s, splitIdx);
          collectRange(splitIdx + 1, e);
        }
        return;
      }
    }

    // 4. Array literal `[a, b, ...]`
    if (tokens[s]!.value === '[' && tokens[e - 1]!.value === ']') {
      let depth = 0;
      let elemStart = s + 1;
      for (let k = s + 1; k < e - 1; k += 1) {
        const v = tokens[k]!.value;
        if (v === '(' || v === '[' || v === '{') depth += 1;
        else if (v === ')' || v === ']' || v === '}') depth -= 1;
        else if (depth === 0 && v === ',') {
          collectRange(elemStart, k);
          elemStart = k + 1;
        }
      }
      collectRange(elemStart, e - 1);
      return;
    }

    // 5. Call expression: helper(`...`) or receiver.filter/join/trim(...)
    if (tokens[e - 1]!.value === ')') {
      let depth = 0;
      let openParen = -1;
      for (let k = e - 1; k >= s; k -= 1) {
        const v = tokens[k]!.value;
        if (v === ')' || v === ']' || v === '}') depth += 1;
        else if (v === '(' || v === '[' || v === '{') {
          depth -= 1;
          if (depth === 0) {
            openParen = k;
            break;
          }
        }
      }
      if (openParen > s) {
        if (openParen === s + 1 && tokens[s]!.kind === 'ident' && CLASS_HELPER_NAMES.has(tokens[s]!.value)) {
          let argDepth = 0;
          let argStart = openParen + 1;
          for (let k = openParen + 1; k < e - 1; k += 1) {
            const v = tokens[k]!.value;
            if (v === '(' || v === '[' || v === '{') argDepth += 1;
            else if (v === ')' || v === ']' || v === '}') argDepth -= 1;
            else if (argDepth === 0 && v === ',') {
              collectRange(argStart, k);
              argStart = k + 1;
            }
          }
          collectRange(argStart, e - 1);
          return;
        }
        if (
          openParen >= s + 2 &&
          tokens[openParen - 2]!.value === '.' &&
          tokens[openParen - 1]!.kind === 'ident' &&
          (tokens[openParen - 1]!.value === 'join' ||
            tokens[openParen - 1]!.value === 'filter' ||
            tokens[openParen - 1]!.value === 'trim')
        ) {
          collectRange(s, openParen - 2);
        }
      }
    }
  };

  collectRange(0, tokens.length);
  return out;
}

export function scanPluginTsxUiHygiene(filePath: string, source: string): PluginUiHygieneViolation[] {
  const violations: PluginUiHygieneViolation[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let interactiveAncestors: string[] = [];
  const checkGlobalKeydown = isPluginClientPath(filePath);
  const sourceLines = checkGlobalKeydown ? source.split(/\r?\n/) : [];

  const checkEmoji = (text: string, startLine: number): void => {
    const match = UI_EMOJI_PATTERN.exec(text);
    if (!match) return;
    // Compute exact line inside multi-line text/string
    const prefix = text.slice(0, match.index);
    let offsetLines = 0;
    for (let k = 0; k < prefix.length; k += 1) {
      if (prefix[k] === '\n') offsetLines += 1;
    }
    violations.push({
      file: filePath,
      line: startLine + offsetLines,
      rule: 'no-ui-emoji',
      message: `UI Emoji "${match[0]}" is forbidden (use plain text and <HelmxIcon> vector icons)`,
    });
  };

  const skipWhitespaceAndComments = (): void => {
    while (i < len) {
      const ch = source[i]!;
      if (ch === '\n') {
        line += 1;
        i += 1;
        continue;
      }
      if (ch <= ' ') {
        i += 1;
        continue;
      }
      if (ch === '/' && source[i + 1] === '/') {
        i += 2;
        while (i < len && source[i] !== '\n') i += 1;
        continue;
      }
      if (ch === '/' && source[i + 1] === '*') {
        i += 2;
        while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
          if (source[i] === '\n') line += 1;
          i += 1;
        }
        i += 2;
        continue;
      }
      break;
    }
  };

  const readQuotedString = (checkForEmoji: boolean): { text: string; startLine: number } => {
    const quote = source[i]!;
    const startLine = line;
    i += 1;
    let text = '';
    while (i < len && source[i] !== quote) {
      if (source[i] === '\\' && i + 1 < len) {
        const next = source[i + 1]!;
        if (next === '\n') line += 1;
        text += next;
        i += 2;
        continue;
      }
      if (source[i] === '\n') line += 1;
      text += source[i]!;
      i += 1;
    }
    if (i < len) i += 1;
    if (checkForEmoji) checkEmoji(text, startLine);
    return { text, startLine };
  };

  const readTemplateLiteral = (): void => {
    i += 1; // skip opening `
    let chunk = '';
    let chunkStartLine = line;
    while (i < len) {
      const ch = source[i]!;
      if (ch === '`') {
        checkEmoji(chunk, chunkStartLine);
        i += 1;
        return;
      }
      if (ch === '\\' && i + 1 < len) {
        const next = source[i + 1]!;
        if (next === '\n') line += 1;
        chunk += next;
        i += 2;
        continue;
      }
      if (ch === '$' && source[i + 1] === '{') {
        checkEmoji(chunk, chunkStartLine);
        i += 2;
        scanCode(true);
        chunk = '';
        chunkStartLine = line;
        continue;
      }
      if (ch === '\n') line += 1;
      chunk += ch;
      i += 1;
    }
    checkEmoji(chunk, chunkStartLine);
  };

  const skipRegexLiteral = (): void => {
    i += 1; // skip opening /
    let inClass = false;
    while (i < len) {
      const ch = source[i]!;
      if (ch === '\\' && i + 1 < len) {
        if (source[i + 1] === '\n') line += 1;
        i += 2;
        continue;
      }
      if (ch === '\n') {
        line += 1;
        i += 1;
        return;
      }
      if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) {
        i += 1;
        while (i < len && /[a-zA-Z]/.test(source[i]!)) i += 1;
        return;
      }
      i += 1;
    }
  };

  /** Look ahead past whitespace/comments from `pos` without mutating scanner state. */
  const peekAfterWs = (startPos: number): number => {
    let p = startPos;
    while (p < len) {
      const c = source[p]!;
      if (c <= ' ') {
        p += 1;
        continue;
      }
      if (c === '/' && source[p + 1] === '/') {
        p += 2;
        while (p < len && source[p] !== '\n') p += 1;
        continue;
      }
      if (c === '/' && source[p + 1] === '*') {
        p += 2;
        while (p < len && !(source[p] === '*' && source[p + 1] === '/')) p += 1;
        p += 2;
        continue;
      }
      break;
    }
    return p;
  };

  /** Check whether `<` at current `i` starts a JSX tag (or fragment) rather than `<` comparison or TS generic. */
  const canStartJsxAtCurrent = (prevToken: string, prevKind: 'none' | 'ident' | 'punct' | 'literal'): boolean => {
    const allowedByPrev =
      prevKind === 'none' ||
      (prevKind === 'punct' && JSX_PREFIX_PUNCT.has(prevToken)) ||
      (prevKind === 'ident' && JSX_PREFIX_KEYWORDS.has(prevToken));
    if (!allowedByPrev) return false;
    const next = source[i + 1];
    if (next === '>') return true; // JSX fragment <>
    if (next === undefined || !isIdentStart(next)) return false;

    // Read candidate tag name
    let p = i + 1;
    while (p < len && isTagNamePart(source[p]!)) p += 1;
    const tag = source.slice(i + 1, p);
    const afterPos = peekAfterWs(p);
    const afterChar = source[afterPos];

    // Generic arrow function `<T,>(...) =>` or `<T extends Foo>(...) =>` or `<T = Foo>(...) =>`
    if (afterChar === ',' || afterChar === '=') return false;
    if (source.slice(afterPos, afterPos + 7) === 'extends' && !isIdentPart(source[afterPos + 7] ?? '')) {
      return false;
    }
    // Lowercase intrinsic element or uppercase component followed by `>`, `/`, attribute name, or `{...}` spread
    if (afterChar === '>' || afterChar === '/' || afterChar === '{' || (afterChar !== undefined && isIdentStart(afterChar))) {
      // Distinguish `return <Foo>(x)` generic call vs JSX — in TSX angle-bracket casts are forbidden,
      // and a generic arrow requires `,` or `extends`, so any valid tag followed by `>` / `/` / attr / `{` is JSX.
      return tag.length > 0;
    }
    return false;
  };

  const scanJsxElement = (): void => {
    const tagStartLine = line;
    i += 1; // skip '<'

    // JSX Fragment <>...</>
    if (source[i] === '>') {
      i += 1;
      scanJsxChildren('');
      return;
    }

    const nameStart = i;
    while (i < len && isTagNamePart(source[i]!)) i += 1;
    const tagName = source.slice(nameStart, i);
    const isIntrinsic = /^[a-z][a-z0-9-]*$/.test(tagName);

    if (tagName === 'select') {
      violations.push({
        file: filePath,
        line: tagStartLine,
        rule: 'no-native-select',
        message: 'native <select> is forbidden (use @helmx/ui <Select> or <MultiSelect>)',
      });
    }

    if (INTERACTIVE_ELEMENT_TAGS.has(tagName) && interactiveAncestors.length > 0) {
      violations.push({
        file: filePath,
        line: tagStartLine,
        rule: 'no-nested-interactive',
        message: `nested interactive <${tagName}> inside <${interactiveAncestors[interactiveAncestors.length - 1]}> is forbidden (use sibling action slots instead)`,
      });
    }

    let searchTypeReported = false;
    let selfClosing = false;
    const savedAncestors = interactiveAncestors;
    interactiveAncestors = [];

    // Parse attributes until `>` or `/>`
    while (i < len) {
      skipWhitespaceAndComments();
      if (i >= len) break;
      const ch = source[i]!;
      if (ch === '>') {
        i += 1;
        break;
      }
      if (ch === '/' && source[i + 1] === '>') {
        selfClosing = true;
        i += 2;
        break;
      }
      if (ch === '{') {
        i += 1;
        scanCode(true);
        continue;
      }
      if (isIdentStart(ch)) {
        const attrLine = line;
        const attrStart = i;
        i += 1;
        while (i < len && (isIdentPart(source[i]!) || source[i] === '-' || source[i] === ':')) i += 1;
        const attrName = source.slice(attrStart, i);

        skipWhitespaceAndComments();
        if (source[i] !== '=') {
          continue;
        }
        i += 1; // skip '='
        skipWhitespaceAndComments();

        const valChar = source[i];
        if (valChar === '"' || valChar === '\'') {
          const { text, startLine } = readQuotedString(true);
          if (tagName === 'input' && attrName === 'type' && !searchTypeReported && text.trim().toLowerCase() === 'search') {
            searchTypeReported = true;
            violations.push({
              file: filePath,
              line: attrLine,
              rule: 'no-search-input',
              message: '<input type="search"> is forbidden (use @helmx/ui <SearchBox> or <Input type="text">)',
            });
          }
          if (isIntrinsic && attrName === 'className') {
            const badTokens = findRawControlTokens(text);
            if (badTokens.length > 0) {
              violations.push({
                file: filePath,
                line: startLine,
                rule: 'no-raw-control-class',
                message: `raw/legacy UI class token(s) [${[...new Set(badTokens)].join(', ')}] on intrinsic <${tagName}> bypass @helmx/ui primitives (use <Button>, <IconButton>, <Input>, <Card>, <Field>, <KvGrid>, <Tabs>, <ModalDialog>, <DropdownMenu>, <Kbd>, or <TimelineRow> for timeline cards)`,
              });
            }
          }
          if (attrName === 'tabIndex' || attrName === 'tabindex') {
            const trimmed = text.trim();
            if (POSITIVE_INT_STRING_RE.test(trimmed)) {
              violations.push({
                file: filePath,
                line: attrLine,
                rule: 'no-positive-tabindex',
                message: `positive tabIndex (${Number.parseInt(trimmed, 10)}) is forbidden (use 0 or -1 to preserve natural DOM tab order)`,
              });
            }
          }
        } else if (valChar === '{') {
          i += 1;
          const exprStart = i;
          const exprStartLine = line;
          scanCode(true);
          const exprEnd = Math.max(exprStart, i - 1);
          const needsStringSlice =
            (tagName === 'input' && attrName === 'type' && !searchTypeReported) || (isIntrinsic && attrName === 'className');
          const needsTabIndex = attrName === 'tabIndex' || attrName === 'tabindex';
          const needsKeyDown = attrName === 'onKeyDown';
          if (needsStringSlice || needsTabIndex || needsKeyDown) {
            const exprSlice = source.slice(exprStart, exprEnd);
            if (needsStringSlice) {
              const values = extractExprStringValues(exprSlice, exprStartLine);
              if (tagName === 'input' && attrName === 'type' && !searchTypeReported) {
                if (values.some((v) => v.text.trim().toLowerCase() === 'search')) {
                  searchTypeReported = true;
                  violations.push({
                    file: filePath,
                    line: attrLine,
                    rule: 'no-search-input',
                    message: '<input type="search"> is forbidden (use @helmx/ui <SearchBox> or <Input type="text">)',
                  });
                }
              }
              if (isIntrinsic && attrName === 'className') {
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
            if (needsTabIndex) {
              const positives = extractExprPositiveIntValues(exprSlice, exprStartLine);
              if (positives.length > 0) {
                violations.push({
                  file: filePath,
                  line: attrLine,
                  rule: 'no-positive-tabindex',
                  message: `positive tabIndex (${positives[0]}) is forbidden (use 0 or -1 to preserve natural DOM tab order)`,
                });
              }
            }
            if (needsKeyDown) {
              const method = findUnconditionalKeydownStopInExpr(exprSlice, exprStartLine);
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
        }
        continue;
      }
      // Fallback: advance one char to guarantee forward progress on malformed input
      if (ch === '\n') line += 1;
      i += 1;
    }

    interactiveAncestors = savedAncestors;
    if (!selfClosing) {
      const pushed = INTERACTIVE_ELEMENT_TAGS.has(tagName);
      if (pushed) interactiveAncestors = [...savedAncestors, tagName];
      try {
        scanJsxChildren(tagName);
      } finally {
        interactiveAncestors = savedAncestors;
      }
    }
  };

  const scanJsxChildren = (openTag: string): void => {
    let textBuf = '';
    let textStartLine = line;
    const flushText = (): void => {
      if (textBuf.length > 0) {
        checkEmoji(textBuf, textStartLine);
        textBuf = '';
      }
    };

    while (i < len) {
      const ch = source[i]!;
      if (ch === '{') {
        flushText();
        i += 1;
        scanCode(true);
        textStartLine = line;
        continue;
      }
      if (ch === '<') {
        if (source[i + 1] === '/') {
          flushText();
          i += 2;
          while (i < len && source[i] !== '>') {
            if (source[i] === '\n') line += 1;
            i += 1;
          }
          if (i < len) i += 1; // skip '>'
          void openTag;
          return;
        }
        if (source[i + 1] === '>' || (source[i + 1] !== undefined && isIdentStart(source[i + 1]!))) {
          flushText();
          scanJsxElement();
          textStartLine = line;
          continue;
        }
      }
      if (textBuf.length === 0) textStartLine = line;
      if (ch === '\n') line += 1;
      textBuf += ch;
      i += 1;
    }
    flushText();
  };

  const peekGlobalKeydownEventName = (afterIdentPos: number): 'keydown' | 'keyup' | null => {
    let p = peekAfterWs(afterIdentPos);
    if (source[p] === '?' && source[p + 1] === '.') p = peekAfterWs(p + 2);
    if (source[p] !== '(') return null;
    p = peekAfterWs(p + 1);
    let parenCount = 0;
    while (source[p] === '(') {
      parenCount += 1;
      p = peekAfterWs(p + 1);
    }
    const q = source[p];
    if (q !== '\'' && q !== '"' && q !== '`') return null;
    p += 1;
    let val = '';
    while (p < len && source[p] !== q) {
      if (q === '`' && source[p] === '$' && source[p + 1] === '{') return null;
      if (source[p] === '\\' && p + 1 < len) {
        val += source[p + 1]!;
        p += 2;
        continue;
      }
      val += source[p]!;
      p += 1;
    }
    if (source[p] !== q) return null;
    if (val !== 'keydown' && val !== 'keyup') return null;
    p = peekAfterWs(p + 1);
    while (parenCount > 0 && source[p] === ')') {
      parenCount -= 1;
      p = peekAfterWs(p + 1);
    }
    if (parenCount !== 0) return null;
    const after = source[p];
    if (after !== ',' && after !== ')') return null;
    return val;
  };

  const scanCode = (stopOnClosingBrace: boolean): void => {
    let braceDepth = 0;
    let prevToken = '';
    let prevKind: 'none' | 'ident' | 'punct' | 'literal' = 'none';
    let expectModuleSpecifier = false;
    const recent: Array<{ token: string; kind: 'ident' | 'punct' | 'literal'; line: number }> = [];
    const pushRecent = (token: string, kind: 'ident' | 'punct' | 'literal', tokLine: number): void => {
      prevToken = token;
      prevKind = kind;
      recent.push({ token, kind, line: tokLine });
      if (recent.length > 6) recent.shift();
    };

    while (i < len) {
      const ch = source[i]!;
      if (ch === '\n') {
        line += 1;
        i += 1;
        continue;
      }
      if (ch <= ' ') {
        i += 1;
        continue;
      }
      if (ch === '/' && source[i + 1] === '/') {
        i += 2;
        while (i < len && source[i] !== '\n') i += 1;
        continue;
      }
      if (ch === '/' && source[i + 1] === '*') {
        i += 2;
        while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
          if (source[i] === '\n') line += 1;
          i += 1;
        }
        i += 2;
        continue;
      }
      if (ch === '{') {
        braceDepth += 1;
        pushRecent('{', 'punct', line);
        expectModuleSpecifier = false;
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (braceDepth === 0 && stopOnClosingBrace) {
          i += 1;
          return;
        }
        if (braceDepth > 0) braceDepth -= 1;
        pushRecent('}', 'punct', line);
        expectModuleSpecifier = false;
        i += 1;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        const tokLine = line;
        readQuotedString(!expectModuleSpecifier);
        pushRecent('str', 'literal', tokLine);
        expectModuleSpecifier = false;
        continue;
      }
      if (ch === '`') {
        const tokLine = line;
        readTemplateLiteral();
        pushRecent('tpl', 'literal', tokLine);
        expectModuleSpecifier = false;
        continue;
      }
      if (ch === '/') {
        const allowRegex =
          prevKind === 'none' ||
          (prevKind === 'punct' && REGEX_PREFIX_PUNCT.has(prevToken)) ||
          (prevKind === 'ident' && REGEX_PREFIX_KEYWORDS.has(prevToken));
        if (allowRegex) {
          const tokLine = line;
          skipRegexLiteral();
          pushRecent('re', 'literal', tokLine);
          expectModuleSpecifier = false;
          continue;
        }
        pushRecent('/', 'punct', line);
        expectModuleSpecifier = false;
        i += 1;
        continue;
      }
      if (ch === '<' && canStartJsxAtCurrent(prevToken, prevKind)) {
        const tokLine = line;
        scanJsxElement();
        pushRecent('jsx', 'literal', tokLine);
        expectModuleSpecifier = false;
        continue;
      }
      if (isIdentStart(ch)) {
        const start = i;
        const tokLine = line;
        i += 1;
        while (i < len && isIdentPart(source[i]!)) i += 1;
        const word = source.slice(start, i);

        if (checkGlobalKeydown && word === 'addEventListener') {
          const rLen = recent.length;
          const dot = rLen >= 1 ? recent[rLen - 1] : undefined;
          const recv = rLen >= 2 ? recent[rLen - 2] : undefined;
          const beforeRecv = rLen >= 3 ? recent[rLen - 3] : undefined;
          const outerRecv = rLen >= 4 ? recent[rLen - 4] : undefined;
          const beforeOuter = rLen >= 5 ? recent[rLen - 5] : undefined;
          if (
            dot &&
            dot.kind === 'punct' &&
            (dot.token === '.' || dot.token === '?.') &&
            recv &&
            recv.kind === 'ident'
          ) {
            let globalTarget: string | null = null;
            let callLine = recv.line;
            const recvHasDotPrefix =
              beforeRecv !== undefined &&
              beforeRecv.kind === 'punct' &&
              (beforeRecv.token === '.' || beforeRecv.token === '?.');
            if (!recvHasDotPrefix && (recv.token === 'window' || recv.token === 'document' || recv.token === 'globalThis')) {
              globalTarget = recv.token;
              callLine = recv.line;
            } else if (
              recvHasDotPrefix &&
              (recv.token === 'window' || recv.token === 'document') &&
              outerRecv !== undefined &&
              outerRecv.kind === 'ident' &&
              outerRecv.token === 'globalThis' &&
              !(
                beforeOuter !== undefined &&
                beforeOuter.kind === 'punct' &&
                (beforeOuter.token === '.' || beforeOuter.token === '?.')
              )
            ) {
              globalTarget = `globalThis.${recv.token}`;
              callLine = outerRecv.line;
            }
            if (globalTarget !== null) {
              const eventName = peekGlobalKeydownEventName(i);
              if (eventName !== null && !hasGlobalKeydownOptOut(sourceLines, callLine)) {
                violations.push({
                  file: filePath,
                  line: callLine,
                  rule: 'no-raw-global-keydown-in-plugin',
                  message: `raw global ${globalTarget}.addEventListener('${eventName}', ...) in plugin client code is forbidden (use ctx.ui.command + usePluginCommand or container-level onKeyDown)`,
                });
              }
            }
          }
        }

        expectModuleSpecifier = word === 'from' || word === 'import';
        pushRecent(word, 'ident', tokLine);
        continue;
      }
      if (ch >= '0' && ch <= '9') {
        const tokLine = line;
        i += 1;
        while (i < len && /[0-9a-zA-Z_.]/.test(source[i]!)) i += 1;
        pushRecent('num', 'literal', tokLine);
        expectModuleSpecifier = false;
        continue;
      }
      if (ch === '=' && source[i + 1] === '>') {
        pushRecent('=>', 'punct', line);
        expectModuleSpecifier = false;
        i += 2;
        continue;
      }
      if (ch === '?' && source[i + 1] === '.' && !(source[i + 2] !== undefined && source[i + 2]! >= '0' && source[i + 2]! <= '9')) {
        pushRecent('?.', 'punct', line);
        expectModuleSpecifier = false;
        i += 2;
        continue;
      }
      if (ch === '.' && source[i + 1] === '.' && source[i + 2] === '.') {
        pushRecent('...', 'punct', line);
        expectModuleSpecifier = false;
        i += 3;
        continue;
      }
      pushRecent(ch, 'punct', line);
      expectModuleSpecifier = false;
      i += 1;
    }
  };

  scanCode(false);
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
