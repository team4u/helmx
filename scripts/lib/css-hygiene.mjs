/**
 * Static CSS source hygiene (pure text scan, zero dependencies).
 *
 * Covers the statically decidable CSS rules from AGENTS §5 and docs/conventions/web-frontend.md:
 *   hover-media-gate   every style rule whose selector list contains :hover must be nested in
 *                      @media (hover: hover) (real hover capability only) or in an explicit
 *                      @media (hover: none) override. Touch browsers keep :hover stuck on the
 *                      tapped element until the next tap elsewhere, which shows up as "stays
 *                      highlighted after tap" on phones. :not(:hover) is not a hover highlight,
 *                      @keyframes frames are not selectors, and (any-hover: hover) is not an
 *                      accepted gate: a touch-primary device with a mouse attached still sticks.
 *                      A media query is a comma-separated OR list: it gates only when every
 *                      branch requires the hover feature; a branch with no hover feature (e.g. a
 *                      bare max-width query) or a `not` prefix never gates.
 *   focus-ring-erasure every :focus-visible style rule (excluding :not(:focus-visible)) that
 *                      erases BOTH `outline` (`none` / `0`) AND `box-shadow: none` must provide
 *                      an explicit focus border/ring (`border-color`, `border`, `--border-focus`,
 *                      `--accent`, or `--focus-ring-soft`), or delegate the visible focus ring in the
 *                      same stylesheet via `:has(<selector>)` (with an explicit ring/border) or
 *                      `<selector>::after` / `::before` (e.g. resize-handle focus bars).
 *
 * @typedef {{ line: number, selector: string }} HoverGateViolation
 * @typedef {{ line: number, selector: string }} FocusRingErasureViolation
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';

// Media feature inside a condition branch: (hover: hover) / (hover: none). `any-hover` never matches.
const HOVER_FEATURE_RE = /\(\s*hover\s*:\s*(hover|none)\s*\)/g;
const MEDIA_NAME_RE = /^@([a-zA-Z-]+)/;

/** Split a media condition list on top-level commas: a comma list is an OR of its branches. */
function splitMediaBranches(params) {
  const branches = [];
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
  return branches.map((branch) => branch.trim()).filter((branch) => branch !== '');
}

/**
 * Hover gate carried by a media condition: 'hover' when every branch requires (hover: hover),
 * 'none' when every branch requires (hover: none), otherwise null. One un-gated branch (e.g. a
 * max-width query) lets the rule match touch devices, and a `not` prefix negates its branch.
 */
function hoverMediaGate(params) {
  const branches = splitMediaBranches(params);
  if (branches.length === 0) return null;
  const kinds = branches.map((branch) => {
    if (/^not\b/i.test(branch)) return null;
    const features = Array.from(branch.matchAll(HOVER_FEATURE_RE), (match) => match[1]);
    if (features.includes('hover')) return 'hover';
    if (features.includes('none')) return 'none';
    return null;
  });
  if (kinds.every((kind) => kind === 'hover')) return 'hover';
  if (kinds.every((kind) => kind === 'none')) return 'none';
  return null;
}

function stripNotPseudo(selector) {
  let rest = selector;
  let prev;
  do {
    prev = rest;
    rest = rest.replace(/:not\([^()]*\)/g, '');
  } while (rest !== prev);
  return rest;
}

function selectorHasHover(selector) {
  return /:hover\b/.test(stripNotPseudo(selector));
}

function selectorHasFocusVisible(selector) {
  return /:focus-visible\b/.test(stripNotPseudo(selector));
}

/** Split a CSS selector list on top-level commas (outside `(...)` and `[...]`). */
function splitSelectorList(selector) {
  const parts = [];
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

function normalizeSelector(selector) {
  return selector.replace(/\s+/g, ' ').trim();
}

/** Extract top-level selector arguments from every `:has(...)` inside `selector`. */
function extractHasInnerSelectors(selector) {
  const results = [];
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

/** Inspect a style rule's direct declaration list for focus erasure and explicit focus indicators. */
function analyzeDeclarations(declarations) {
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

/** Parse CSS style rules with exact line numbers and direct declarations (excluding @keyframes frames). */
function collectStyleRules(css) {
  const text = blankCommentsAndStrings(css);
  /** @type {Array<{ line: number, selector: string, declarations: string }>} */
  const rules = [];
  /** @type {Array<{ kind: 'at-rule' | 'style', keyframes: boolean, selector: string, selectorLine: number, declarations: string }>} */
  const stack = [];
  let prelude = '';
  let preludeLine = 1;
  let line = 1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n') line += 1;
    if (ch === '{') {
      const head = prelude.trim();
      const inKeyframes = stack.some((f) => f.keyframes);
      if (head.startsWith('@')) {
        const name = MEDIA_NAME_RE.exec(head);
        const kind = name ? name[1].toLowerCase() : '';
        stack.push({
          kind: 'at-rule',
          keyframes: inKeyframes || kind.endsWith('keyframes'),
          selector: '',
          selectorLine: preludeLine,
          declarations: '',
        });
      } else {
        stack.push({
          kind: 'style',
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
          rules.push({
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

  return rules;
}

/**
 * Report every :focus-visible style rule that erases BOTH outline (`none`/`0`) and `box-shadow: none`
 * without providing an explicit focus border/ring (either directly or delegated in the same stylesheet
 * via `:has(<selector>)` with an explicit focus ring/border or `<selector>::after`/`::before` focus bar).
 */
export function findFocusRingErasureRules(css) {
  const rules = collectStyleRules(css);
  const analyzed = rules.map((rule) => ({
    ...rule,
    selectors: splitSelectorList(rule.selector),
    info: analyzeDeclarations(rule.declarations),
  }));

  const delegatedHas = new Set();
  const delegatedPseudo = new Set();

  for (const rule of analyzed) {
    if (rule.info.hasAnyFocusRing) {
      for (const sel of rule.selectors) {
        for (const inner of extractHasInnerSelectors(sel)) {
          if (selectorHasFocusVisible(inner)) {
            delegatedHas.add(inner);
          }
        }
      }
    }
    if (rule.info.hasVisualBar) {
      for (const sel of rule.selectors) {
        const match = /^([\s\S]*?:focus-visible)\s*::?(?:after|before)\b/i.exec(sel);
        if (match && selectorHasFocusVisible(match[1])) {
          delegatedPseudo.add(normalizeSelector(match[1]));
        }
      }
    }
  }

  /** @type {FocusRingErasureViolation[]} */
  const violations = [];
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
      line: rule.line,
      selector: normalizeSelector(rule.selector).slice(0, 120),
    });
  }

  violations.sort((a, b) => a.line - b.line);
  return violations;
}

/** Blank comment bodies and string literals (newlines preserved so line numbers stay exact). */
function blankCommentsAndStrings(css) {
  return css.replace(
    /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
    (match) => match.replace(/[^\n]/g, ' '),
  );
}

/** Report every style rule whose selector contains :hover outside a hover media gate. */
export function findUngatedHoverRules(css) {
  const text = blankCommentsAndStrings(css);
  /** @type {HoverGateViolation[]} */
  const violations = [];
  /** @type {Array<{ hoverGate: null | 'hover' | 'none', keyframes: boolean }>} */
  const stack = [];
  let prelude = '';
  let preludeLine = 1;
  let line = 1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n') line += 1;
    if (ch === '{') {
      const head = prelude.trim();
      const frame = { hoverGate: null, keyframes: false };
      if (head.startsWith('@')) {
        const name = MEDIA_NAME_RE.exec(head);
        const kind = name ? name[1].toLowerCase() : '';
        if (kind === 'media') {
          frame.hoverGate = hoverMediaGate(head.slice(name[0].length));
        } else if (kind.endsWith('keyframes')) {
          frame.keyframes = true;
        }
      } else if (head !== '' && selectorHasHover(head) && !stack.some((f) => f.hoverGate || f.keyframes)) {
        violations.push({ line: preludeLine, selector: head.replace(/\s+/g, ' ').slice(0, 120) });
      }
      stack.push(frame);
      prelude = '';
      continue;
    }
    if (ch === '}') {
      stack.pop();
      prelude = '';
      continue;
    }
    if (ch === ';') {
      prelude = '';
      continue;
    }
    if (prelude.trim() === '') preludeLine = line;
    prelude += ch;
  }
  return violations;
}

/** Collect source stylesheets: every .css under packages/<name>/src (recursive); test fixtures and dist are out of scope. */
export function collectSourceCssFiles(repoRoot) {
  const packagesDir = path.join(repoRoot, 'packages');
  let entries;
  try {
    entries = readdirSync(packagesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  const walk = (dir, prefix) => {
    let children;
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      if (child.isDirectory()) walk(path.join(dir, child.name), `${prefix}/${child.name}`);
      else if (child.isFile() && child.name.endsWith('.css')) files.push(`${prefix}/${child.name}`);
    }
  };
  for (const entry of entries) {
    if (entry.isDirectory()) walk(path.join(packagesDir, entry.name, 'src'), `packages/${entry.name}/src`);
  }
  return files.sort();
}
