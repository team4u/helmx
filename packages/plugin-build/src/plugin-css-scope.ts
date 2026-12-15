/**
 * Build-time layered, zero-specificity CSS scoping for Helmx plugin stylesheets.
 * Wraps rules in `@layer plugin-ui` (keeping leading `@charset`/`@import` outside),
 * scopes selectors under `:where([data-plugin-id="<id>"])`, and prefixes `@keyframes`
 * names and matching `animation` / `animation-name` declarations per plugin.
 */
import { HelmxError } from '@helmx/protocol';
import postcss, { type AnyNode, type AtRule, type ChildNode, type Root, type Rule } from 'postcss';

export const PLUGIN_CSS_SCOPE_ATTR = 'data-plugin-id' as const;
export const PLUGIN_LAYER_NAME = 'plugin-ui' as const;

const KEYFRAMES_AT_RULES = new Set(['keyframes', '-webkit-keyframes', '-moz-keyframes']);
const RECURSIVE_AT_RULES = new Set([
  'media',
  'supports',
  'container',
  'layer',
  'scope',
  'starting-style',
  'document',
  '-moz-document',
]);
const ANIMATION_PROPERTIES = new Set([
  'animation',
  'animation-name',
  '-webkit-animation',
  '-webkit-animation-name',
  '-moz-animation',
  '-moz-animation-name',
]);
const ANIMATION_KEYWORDS = new Set(
  'none initial inherit unset revert revert-layer infinite normal reverse alternate alternate-reverse forwards backwards both running paused ease ease-in ease-out ease-in-out linear step-start step-end auto'.split(
    ' ',
  ),
);

const ROOT_SCOPE_SELECTOR_RE = /^(:root|:host|html|body)(?=[\s>+~.:[#]|$)(.*)$/i;
const COMMENT_OR_STRING_RE = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?(?:\*\/|$)/g;
const SELECTOR_TOKEN_RE =
  /\\(?:[0-9a-fA-F]{1,6}[ \t\r\n\f]?|[\s\S])|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?(?:\*\/|$)|[()[\]>+~]|[ \t\r\n\f]+|[^\\"'/()[\]>+~ \t\r\n\f]+|\//g;
const ANIM_VALUE_TOKEN_RE =
  /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[()]|[a-zA-Z_-][a-zA-Z0-9_-]*/g;

const stripCssComments = (text: string): string =>
  text.includes('/*') ? text.replace(COMMENT_OR_STRING_RE, (m) => (m.startsWith('/*') ? '' : m)) : text;

const buildKeyframePrefix = (pluginId: string): string =>
  `helmx-kf-${pluginId.replace(/[^a-zA-Z0-9-]/g, (ch) => {
    const cp = ch.codePointAt(0);
    return cp !== undefined ? `_${cp.toString(16)}_` : '_';
  })}-`;

/** Finds the first top-level CSS combinator (`' '`, `'>'`, `'+'`, `'~'`) outside strings, parens, brackets, escapes, and comments. */
function findFirstTopLevelCombinator(selector: string): ' ' | '>' | '+' | '~' | null {
  let paren = 0;
  let bracket = 0;
  let sawCompound = false;
  let sawSpaceAfterCompound = false;

  for (const m of selector.matchAll(SELECTOR_TOKEN_RE)) {
    const tok = m[0];
    if (tok.startsWith('/*')) continue;
    if (paren === 0 && bracket === 0) {
      if (tok === '>' || tok === '+' || tok === '~') return tok;
      if (/^[ \t\r\n\f]+$/.test(tok)) {
        if (sawCompound) sawSpaceAfterCompound = true;
        continue;
      }
      if (sawSpaceAfterCompound) return ' ';
    }
    if (tok === '(') paren += 1;
    else if (tok === ')' && paren > 0) paren -= 1;
    else if (tok === '[') bracket += 1;
    else if (tok === ']' && bracket > 0) bracket -= 1;
    sawCompound = true;
  }
  return null;
}

/** Rewrites one selector to match both inline descendants and self-stamped portal roots. */
function scopeSingleSelector(rawSelector: string, scopeAttr: string): string {
  const trimmed = rawSelector.trim();
  if (!trimmed) return '';
  if (trimmed.includes(`[${PLUGIN_CSS_SCOPE_ATTR}=`)) return trimmed;
  if (trimmed.startsWith('+') || trimmed.startsWith('~')) return '';

  const firstCombinator = findFirstTopLevelCombinator(trimmed);
  const isSibling = firstCombinator === '+' || firstCombinator === '~';

  if (/^(:root|:host|html|body)$/i.test(trimmed)) return scopeAttr;
  const rootPrefix = ROOT_SCOPE_SELECTOR_RE.exec(trimmed);
  if (rootPrefix) return isSibling ? '' : `${scopeAttr}${rootPrefix[2] ?? ''}`;

  if (trimmed === '*' || /^\*(?=[\s>+~])/.test(trimmed) || isSibling) {
    return `${scopeAttr} ${trimmed}`;
  }
  const leadingTag = /^([a-zA-Z_-][a-zA-Z0-9_-]*)(.*)$/.exec(trimmed);
  if (leadingTag) return `${scopeAttr} ${trimmed}, ${leadingTag[1]}${scopeAttr}${leadingTag[2] ?? ''}`;
  return `${scopeAttr} ${trimmed}, ${scopeAttr}${trimmed}`;
}

function scopeSelectorList(selectorText: string, scopeAttr: string): string {
  const clean = stripCssComments(selectorText).trim();
  if (!clean) return selectorText;
  return postcss.list
    .comma(clean)
    .map((part) => scopeSingleSelector(part, scopeAttr))
    .filter(Boolean)
    .join(', ');
}

function scopeNestedSelectorList(
  prelude: string,
  scopeAttr: string,
): { changed: boolean; droppedAll: boolean; text: string } {
  const clean = stripCssComments(prelude).trim();
  if (!clean) return { changed: false, droppedAll: false, text: prelude };

  const out: string[] = [];
  let changed = false;
  for (const part of postcss.list.comma(clean)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.includes(`[${PLUGIN_CSS_SCOPE_ATTR}=`)) {
      out.push(trimmed);
    } else if (trimmed.startsWith('+') || trimmed.startsWith('~')) {
      out.push(`${scopeAttr} & ${trimmed}`);
      changed = true;
    } else {
      const comb = findFirstTopLevelCombinator(trimmed);
      if (comb === '+' || comb === '~') {
        changed = true;
        if (!ROOT_SCOPE_SELECTOR_RE.test(trimmed)) out.push(`${scopeAttr} ${trimmed}`);
      } else {
        out.push(trimmed);
      }
    }
  }
  if (out.length === 0 && changed) return { changed: true, droppedAll: true, text: '' };
  return changed ? { changed: true, droppedAll: false, text: out.join(', ') } : { changed: false, droppedAll: false, text: prelude };
}

function rewriteAnimationValue(value: string, keyframeMap: ReadonlyMap<string, string>): string {
  let parenDepth = 0;
  return value.replace(ANIM_VALUE_TOKEN_RE, (tok, offset: number) => {
    if (tok.startsWith('/*')) return tok;
    if (tok === '(') {
      parenDepth += 1;
      return tok;
    }
    if (tok === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      return tok;
    }
    if (parenDepth > 0) return tok;
    const ch = tok[0]!;
    if (ch === '"' || ch === "'") {
      const inner = tok.length >= 2 && tok.endsWith(ch) ? tok.slice(1, -1) : '';
      const renamed = keyframeMap.get(inner);
      return renamed !== undefined ? `${ch}${renamed}${ch}` : tok;
    }
    const prev = offset > 0 ? value[offset - 1]! : '';
    const next = offset + tok.length < value.length ? value[offset + tok.length]! : '';
    if (/[0-9.]/.test(prev) || next === '(' || tok.startsWith('--') || ANIMATION_KEYWORDS.has(tok.toLowerCase())) {
      return tok;
    }
    return keyframeMap.get(tok) ?? tok;
  });
}

function ancestors(node: ChildNode): AnyNode[] {
  const chain: AnyNode[] = [];
  for (let cur: AnyNode = node; cur.parent && cur.parent.type !== 'root'; ) {
    cur = cur.parent as AnyNode;
    chain.push(cur);
  }
  return chain;
}

const insidePassThroughAtRule = (node: ChildNode): boolean =>
  ancestors(node).some((a) => a.type === 'atrule' && !RECURSIVE_AT_RULES.has(a.name.toLowerCase()));
const hasRuleAncestor = (node: ChildNode): boolean => ancestors(node).some((a) => a.type === 'rule');

function removeKeepingLeadingWhitespace(node: ChildNode): void {
  const parent = node.parent;
  const siblings = parent?.nodes;
  const next = siblings?.[siblings.indexOf(node) + 1];
  const leading = node.raws.before ?? '';
  const nextLeading = next?.raws.before ?? '';
  node.remove();
  if (next) next.raws.before = leading + nextLeading;
  else if (parent) parent.raws.after = leading + (parent.raws.after ?? '');
  const lastStmt = [...(parent?.nodes ?? [])].reverse().find((c) => c.type !== 'comment');
  if (parent && lastStmt && (lastStmt.type === 'decl' || (lastStmt.type === 'atrule' && lastStmt.nodes === undefined))) {
    parent.raws.semicolon = true;
  }
}

export function scopePluginCss(css: string, pluginId: string): string {
  if (css.trim() === '' || pluginId.trim() === '') return css;
  const scopeAttr = `:where([${PLUGIN_CSS_SCOPE_ATTR}="${pluginId.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"])`;
  const kfPrefix = buildKeyframePrefix(pluginId);

  let root: Root;
  try {
    root = postcss.parse(css);
  } catch (err) {
    throw new HelmxError(
      'client_compile_failed',
      `plugin ${pluginId} stylesheet cannot be scoped: ${err instanceof Error ? err.message : String(err)}`,
      422,
      { pluginId },
    );
  }

  const leadingNodes: AtRule[] = [];
  for (const node of root.nodes) {
    if (node.type === 'comment') continue;
    if (node.type !== 'atrule' || node.nodes !== undefined || !/^(charset|import)$/i.test(node.name)) break;
    leadingNodes.push(node);
  }
  const leadingSet = new Set<unknown>(leadingNodes);
  const leadingEnd = leadingNodes.at(-1)?.source?.end?.offset ?? 0;
  const significant = root.nodes.filter((n) => n.type !== 'comment' && !leadingSet.has(n));
  const wrapper = significant[0];
  const alreadyWrapped =
    significant.length === 1 &&
    wrapper?.type === 'atrule' &&
    wrapper.name.toLowerCase() === 'layer' &&
    wrapper.params === PLUGIN_LAYER_NAME;

  const keyframes: Array<{ rule: AtRule; unquotedName: string; scopedName: string; quote: string | null }> = [];
  root.walkAtRules((atRule) => {
    if (!KEYFRAMES_AT_RULES.has(atRule.name.toLowerCase()) || insidePassThroughAtRule(atRule)) return;
    const m = /^(@(?:-webkit-|-moz-)?keyframes)\s+(?:"([^"]+)"|'([^']+)'|([a-zA-Z_-][a-zA-Z0-9_-]*))$/i.exec(
      `@${atRule.name} ${atRule.params}`,
    );
    if (!m) return;
    const quote = m[2] !== undefined ? '"' : m[3] !== undefined ? "'" : null;
    const unquotedName = (m[2] ?? m[3] ?? m[4])!;
    const scopedName = unquotedName.startsWith(kfPrefix) ? unquotedName : `${kfPrefix}${unquotedName}`;
    keyframes.push({ rule: atRule, unquotedName, scopedName, quote });
  });
  const keyframeMap = new Map(keyframes.map((k) => [k.unquotedName, k.scopedName]));

  const rules: Rule[] = [];
  root.walkRules((r) => {
    rules.push(r);
  });
  for (const rule of rules) {
    if (rule.root() !== root || insidePassThroughAtRule(rule)) continue;
    if (hasRuleAncestor(rule)) {
      const nested = scopeNestedSelectorList(rule.selector, scopeAttr);
      if (nested.droppedAll) removeKeepingLeadingWhitespace(rule);
      else if (nested.changed) {
        rule.selector = nested.text;
        rule.raws.between = ' ';
      }
      continue;
    }
    const scoped = scopeSelectorList(rule.selector, scopeAttr);
    if (!scoped) removeKeepingLeadingWhitespace(rule);
    else {
      rule.selector = scoped;
      rule.raws.between = ' ';
    }
  }

  root.walkDecls((decl) => {
    if (
      decl.root() === root &&
      hasRuleAncestor(decl) &&
      !insidePassThroughAtRule(decl) &&
      ANIMATION_PROPERTIES.has(decl.prop.toLowerCase())
    ) {
      const raw = decl.raws.value;
      decl.value = rewriteAnimationValue(decl.value, keyframeMap);
      decl.raws.value = { value: decl.value, raw: rewriteAnimationValue(raw?.raw ?? decl.value, keyframeMap) };
    }
  });

  for (const { rule, scopedName, quote } of keyframes) {
    rule.params = quote ? `${quote}${scopedName}${quote}` : scopedName;
    rule.raws.afterName = ' ';
    rule.raws.between = ' ';
  }

  const rest = root.toString().slice(leadingEnd);
  const leading = css.slice(0, leadingEnd);
  if (rest.trim() === '') return leading;
  return alreadyWrapped ? leading + rest : `${leading}@layer ${PLUGIN_LAYER_NAME} {\n${rest}\n}`;
}
