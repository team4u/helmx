/**
 * Static UI TSX source hygiene (TypeScript Compiler API, zero extra lint dependencies).
 *
 * Enforces the Helmx UI HIG and full-keyboard navigation static invariants across business UI sources
 * (`packages/web/src/**\/*.tsx` and `packages/plugins/src/*\/client/**\/*.tsx`):
 *   no-native-select               native `<select>` is forbidden (use `@helmx/ui` `<Select>` / `<MultiSelect>`);
 *   no-search-input                `<input type="search">` is forbidden (use `<SearchBox>` or `<Input type="text">`);
 *   no-ui-emoji                    UI Emoji in JSX text or string/template literals (excluding comments & imports) is forbidden;
 *   no-raw-control-class           raw `.btn` / `.btn-*` / `.input` / `.input-sm` and retired legacy container/modal/tab/kbd
 *                                  classes plus retired hand-assembled timeline row heads (use @helmx/ui <TimelineRow>)
 *                                  class tokens (`section-flat`, `form-grid`, `kv-list`, `tabs-bar`, `tab-btn`, the whole legacy
 *                                  `modal` / `modal-*` vocabulary — `modal-backdrop`, `modal-confirm`, `modal-header`, `modal-title`,
 *                                  `modal-body`, `modal-footer`, `modal-fullscreen` —, `dropdown-panel`, `kbd-hint`, `card`)
 *                                  bypassing SDK are forbidden strictly on intrinsic lowercase JSX elements (`<button>`, `<input>`,
 *                                  `<a>`, `<div>`, `<span>`, `<kbd>`, ...), avoiding false positives on SDK/component wrappers
 *                                  (`<CopyButton>`, `<Card>`, `<TabsList>`) and hyphenated domain classes (e.g. `chg-compact-slot-btn`,
 *                                  `sidebar-search-input`, `overview-card`, `preview-modal-body`).
 *   no-positive-tabindex           JSX `tabIndex` with positive integer literal (`> 0`) is forbidden;
 *   no-nested-interactive          direct/descendant static JSX nesting of interactive elements (`button`, `a`, `Button`, `IconButton`) is forbidden;
 *   no-unconditional-keydown-stop  `onKeyDown` arrow/function expressions unconditionally calling `*.stopPropagation()` without a key/condition guard are forbidden;
 *   no-raw-global-keydown-in-plugin raw `window`/`document`/`globalThis.addEventListener('keydown'|'keyup', ...)` in plugin client code is forbidden
 *                                  (use `ctx.ui.command` + `usePluginCommand` or container-level `onKeyDown`; narrow opt-out requires an explicit
 *                                  `// helmx-hygiene-allow(no-raw-global-keydown-in-plugin): <reason>` comment on the same or preceding line).
 *
 * @typedef {'no-native-select' | 'no-search-input' | 'no-ui-emoji' | 'no-raw-control-class' | 'no-positive-tabindex' | 'no-nested-interactive' | 'no-unconditional-keydown-stop' | 'no-raw-global-keydown-in-plugin'} UiHygieneRule
 * @typedef {{ file: string, line: number, rule: UiHygieneRule, message: string }} UiHygieneViolation
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Matches colorful Emoji presentation codepoints, text-presentation pictographs paired with FE0F,
 * Regional Indicator flags, keycap Emoji sequences, and Misc Symbols / Emoji blocks while preserving
 * restrained UI typography (arrows → ← ↑ ↓, bullets •, ellipses …, dashes — –, math ± ≤ ≥ ≠, keycaps ⌘ ⌥ ⇧ ⌃, ✓ ✕ ×).
 */
export const UI_EMOJI_PATTERN =
  /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|[\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2764}])/u;

/**
 * Standalone host control and retired legacy container/modal/tab/kbd class tokens that must
 * come from `@helmx/ui` primitives rather than raw HTML tags. The bare `modal` / `modal-*`
 * family is SDK-reserved (legacy `Dialog` / `AlertDialog` vocabulary superseded by `ModalDialog`);
 * domain classes must carry their own prefix (e.g. `preview-modal-body`, `mermaid-modal-header`).
 */
const RAW_CONTROL_CLASS_TOKEN_RE =
  /^(?:btn(?:-[a-z0-9_-]+)?|input(?:-sm)?|section-flat|form-grid|kv-list|tabs-bar|tab-btn|modal(?:-[a-z0-9_-]+)?|dropdown-panel|kbd-hint|card|trace-row(?:-left|-right|-chevron|-link|-error)?|trace-entry(?:-error)?|trace-tool-name|trace-tool-summary|trace-io-toggle(?:-open)?|trace-block(?:-head|-view)?|trace-group-summary(?:-multi|-error)?|trace-group-(?:leading|title|badge|badge-error|meta))$/;

const CLASS_HELPER_NAMES = new Set(['clsx', 'cx', 'cn', 'joinClass', 'joinClasses', 'classNames']);
const INTERACTIVE_ELEMENT_TAGS = new Set(['button', 'a', 'Button', 'IconButton']);
const POSITIVE_INT_STRING_RE = /^\+?[1-9]\d*$/;
const ALLOW_GLOBAL_KEYDOWN_RE =
  /(?:\/\/\s*helmx-hygiene-allow\(no-raw-global-keydown-in-plugin\)\s*:\s*\S|\/\*\s*helmx-hygiene-allow\(no-raw-global-keydown-in-plugin\)\s*:\s*(?!\*\/)\S)/;

/** Whether `filePath` is plugin client code subject to `no-raw-global-keydown-in-plugin`. */
export function isPluginClientPath(filePath) {
  const posix = filePath.replace(/\\/g, '/');
  if (posix.startsWith('packages/web/') || posix.includes('/packages/web/')) return false;
  if (posix.startsWith('packages/ui/') || posix.includes('/packages/ui/')) return false;
  if (posix.startsWith('packages/plugins/src/') || posix.includes('/packages/plugins/src/')) {
    return /(?:^|\/)packages\/plugins\/src\/[^/]+\/client(?:\/|\.tsx$)/.test(posix);
  }
  return true;
}

function hasGlobalKeydownOptOut(sourceLines, line) {
  const cur = sourceLines[line - 1] ?? '';
  if (ALLOW_GLOBAL_KEYDOWN_RE.test(cur)) return true;
  const prev = line >= 2 ? (sourceLines[line - 2] ?? '') : '';
  return ALLOW_GLOBAL_KEYDOWN_RE.test(prev);
}

/** Placeholder substituted for `${...}` inside template literals when checking standalone class tokens. */
const TEMPLATE_EXPR_PLACEHOLDER = '___expr___';

function unwrapExpr(ts, expr) {
  let cur = expr;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Collect statically reachable string values produced by a JSX attribute expression
 * (skipping ternary conditions, comparison operands, and object index keys so expressions
 * like `kind === 'input' ? 'field-row' : 'other'` never false-positive).
 *
 * @param {typeof import('typescript')} ts
 * @param {import('typescript').Node} expr
 * @param {Array<{ text: string, node: import('typescript').Node }>} out
 */
function collectStringValues(ts, expr, out) {
  const cur = unwrapExpr(ts, expr);
  if (!cur) return;

  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) {
    out.push({ text: cur.text, node: cur });
    return;
  }

  if (ts.isTemplateExpression(cur)) {
    const headText = cur.head.text;
    let synthetic = headText;
    let prevEndsAttached = headText.length > 0 && !/\s$/.test(headText);
    for (const span of cur.templateSpans) {
      const spanValues = [];
      collectStringValues(ts, span.expression, spanValues);
      const literalText = span.literal.text;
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
        out.push({ text, node: v.node });
      }

      synthetic +=
        (startsWithBoundary ? ' ' : '') +
        TEMPLATE_EXPR_PLACEHOLDER +
        (endsWithBoundary ? ' ' : '') +
        literalText;

      prevEndsAttached = literalText.length > 0 ? !/\s$/.test(literalText) : !endsWithBoundary;
    }
    out.push({ text: synthetic, node: cur });
    return;
  }

  if (ts.isConditionalExpression(cur)) {
    collectStringValues(ts, cur.whenTrue, out);
    collectStringValues(ts, cur.whenFalse, out);
    return;
  }

  if (ts.isBinaryExpression(cur)) {
    const op = cur.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      collectStringValues(ts, cur.right, out);
    } else if (
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.PlusToken
    ) {
      collectStringValues(ts, cur.left, out);
      collectStringValues(ts, cur.right, out);
    }
    return;
  }

  if (ts.isArrayLiteralExpression(cur)) {
    for (const el of cur.elements) {
      if (ts.isSpreadElement(el)) collectStringValues(ts, el.expression, out);
      else collectStringValues(ts, el, out);
    }
    return;
  }

  if (ts.isCallExpression(cur)) {
    const callee = unwrapExpr(ts, cur.expression);
    if (ts.isIdentifier(callee) && CLASS_HELPER_NAMES.has(callee.text)) {
      for (const arg of cur.arguments) {
        if (ts.isSpreadElement(arg)) collectStringValues(ts, arg.expression, out);
        else collectStringValues(ts, arg, out);
      }
      return;
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      if (method === 'join' || method === 'filter' || method === 'trim') {
        collectStringValues(ts, callee.expression, out);
      }
    }
  }
}

function extractAttrStringValues(ts, initializer) {
  const out = [];
  if (!initializer) return out;
  if (ts.isStringLiteral(initializer)) {
    out.push({ text: initializer.text, node: initializer });
    return out;
  }
  if (ts.isJsxExpression(initializer) && initializer.expression) {
    collectStringValues(ts, initializer.expression, out);
  }
  return out;
}

function isModuleSpecifierLiteral(ts, node) {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isImportDeclaration(parent) && parent.moduleSpecifier === node) return true;
  if (ts.isExportDeclaration(parent) && parent.moduleSpecifier === node) return true;
  return false;
}

function findRawControlTokens(classText) {
  const matched = [];
  for (const rawToken of classText.split(/\s+/)) {
    if (!rawToken) continue;
    if (RAW_CONTROL_CLASS_TOKEN_RE.test(rawToken)) {
      matched.push(rawToken.replaceAll(TEMPLATE_EXPR_PLACEHOLDER, '${...}'));
    }
  }
  return matched;
}

/** Collect statically reachable positive integer literals from a JSX `tabIndex` expression. */
function collectPositiveTabIndexLiterals(ts, expr, out) {
  const cur = unwrapExpr(ts, expr);
  if (!cur) return;
  if (ts.isNumericLiteral(cur)) {
    const num = Number(cur.text);
    if (Number.isInteger(num) && num > 0) out.push({ value: num, node: cur });
    return;
  }
  if (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.PlusToken) {
    collectPositiveTabIndexLiterals(ts, cur.operand, out);
    return;
  }
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) {
    const trimmed = cur.text.trim();
    if (POSITIVE_INT_STRING_RE.test(trimmed)) {
      out.push({ value: Number.parseInt(trimmed, 10), node: cur });
    }
    return;
  }
  if (ts.isConditionalExpression(cur)) {
    collectPositiveTabIndexLiterals(ts, cur.whenTrue, out);
    collectPositiveTabIndexLiterals(ts, cur.whenFalse, out);
    return;
  }
  if (ts.isBinaryExpression(cur)) {
    const op = cur.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      collectPositiveTabIndexLiterals(ts, cur.right, out);
    } else if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      collectPositiveTabIndexLiterals(ts, cur.left, out);
      collectPositiveTabIndexLiterals(ts, cur.right, out);
    }
  }
}

/** Return `'stopPropagation' | 'stopImmediatePropagation'` when `expr` unconditionally calls it. */
function findDirectStopPropagationCall(ts, expr) {
  const cur = unwrapExpr(ts, expr);
  if (!cur) return null;
  if (ts.isVoidExpression(cur)) return findDirectStopPropagationCall(ts, cur.expression);
  if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    return findDirectStopPropagationCall(ts, cur.left) ?? findDirectStopPropagationCall(ts, cur.right);
  }
  if (ts.isCallExpression(cur)) {
    const callee = unwrapExpr(ts, cur.expression);
    if (
      ts.isPropertyAccessExpression(callee) &&
      (callee.name.text === 'stopPropagation' || callee.name.text === 'stopImmediatePropagation')
    ) {
      return { method: callee.name.text, node: cur };
    }
  }
  return null;
}

/** Inspect an `onKeyDown` arrow/function expression for unconditional `*.stopPropagation()`. */
function findUnconditionalKeydownStop(ts, initializer) {
  if (!initializer || !ts.isJsxExpression(initializer) || !initializer.expression) return null;
  const fn = unwrapExpr(ts, initializer.expression);
  if (!fn || (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn))) return null;
  if (ts.isBlock(fn.body)) {
    for (const stmt of fn.body.statements) {
      if (ts.isIfStatement(stmt) || ts.isSwitchStatement(stmt) || ts.isThrowStatement(stmt)) {
        break;
      }
      if (ts.isReturnStatement(stmt)) {
        if (stmt.expression) {
          const hit = findDirectStopPropagationCall(ts, stmt.expression);
          if (hit) return hit;
        }
        break;
      }
      if (ts.isExpressionStatement(stmt)) {
        const hit = findDirectStopPropagationCall(ts, stmt.expression);
        if (hit) return hit;
      }
    }
    return null;
  }
  return findDirectStopPropagationCall(ts, fn.body);
}

/** Resolve global event target label (`window` / `document` / `globalThis`) when receiver is a global object. */
function resolveGlobalListenerTarget(ts, receiver) {
  const cur = unwrapExpr(ts, receiver);
  if (!cur) return null;
  if (ts.isIdentifier(cur)) {
    if (cur.text === 'window' || cur.text === 'document' || cur.text === 'globalThis') {
      return cur.text;
    }
    return null;
  }
  if (ts.isPropertyAccessExpression(cur)) {
    const base = unwrapExpr(ts, cur.expression);
    if (
      ts.isIdentifier(base) &&
      base.text === 'globalThis' &&
      (cur.name.text === 'window' || cur.name.text === 'document')
    ) {
      return `globalThis.${cur.name.text}`;
    }
  }
  return null;
}

/**
 * Analyze a single TSX source file for the 8 Helmx UI HIG & keyboard static hygiene rules.
 *
 * @param {typeof import('typescript')} ts
 * @param {string} filePath
 * @param {string} source
 * @param {import('typescript').SourceFile} [existingSourceFile]
 * @returns {{ violations: UiHygieneViolation[] }}
 */
export function analyzeUiSource(ts, filePath, source, existingSourceFile = undefined) {
  const sourceFile =
    existingSourceFile ?? ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  /** @type {UiHygieneViolation[]} */
  const violations = [];
  const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const checkGlobalKeydown = isPluginClientPath(filePath);
  const sourceLines = checkGlobalKeydown ? source.split(/\r?\n/) : [];

  const checkOpeningElement = (el, interactiveAncestors) => {
    const tag = ts.isIdentifier(el.tagName) ? el.tagName.text : null;

    // Rule 1: Native <select> forbidden.
    if (tag === 'select') {
      violations.push({
        file: filePath,
        line: lineOf(el),
        rule: 'no-native-select',
        message: 'native <select> is forbidden (use @helmx/ui <Select> or <MultiSelect>)',
      });
    }

    // Rule 6: Nested interactive elements forbidden.
    if (tag !== null && INTERACTIVE_ELEMENT_TAGS.has(tag) && interactiveAncestors.length > 0) {
      violations.push({
        file: filePath,
        line: lineOf(el),
        rule: 'no-nested-interactive',
        message: `nested interactive <${tag}> inside <${interactiveAncestors[interactiveAncestors.length - 1]}> is forbidden (use sibling action slots instead)`,
      });
    }

    for (const attr of el.attributes.properties) {
      if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name)) continue;
      const attrName = attr.name.text;

      // Rule 2: <input type="search"> forbidden.
      if (tag === 'input' && attrName === 'type') {
        const values = extractAttrStringValues(ts, attr.initializer);
        if (values.some((v) => v.text.trim().toLowerCase() === 'search')) {
          violations.push({
            file: filePath,
            line: lineOf(attr),
            rule: 'no-search-input',
            message: '<input type="search"> is forbidden (use @helmx/ui <SearchBox> or <Input type="text">)',
          });
        }
      }

      // Rule 4: Raw control and retired legacy container/modal/tab/kbd class tokens bypassing SDK on intrinsic lowercase HTML elements.
      if (tag !== null && /^[a-z]/.test(tag) && attrName === 'className') {
        const values = extractAttrStringValues(ts, attr.initializer);
        const badTokens = new Set();
        let firstLine = lineOf(attr);
        for (const value of values) {
          const found = findRawControlTokens(value.text);
          if (found.length > 0) {
            const valueLine = lineOf(value.node);
            if (badTokens.size === 0 || valueLine < firstLine) firstLine = valueLine;
            for (const token of found) badTokens.add(token);
          }
        }
        if (badTokens.size > 0) {
          violations.push({
            file: filePath,
            line: firstLine,
            rule: 'no-raw-control-class',
            message: `raw/legacy UI class token(s) [${[...badTokens].join(', ')}] on intrinsic <${tag}> bypass @helmx/ui primitives (use <Button>, <IconButton>, <Input>, <Card>, <Field>, <KvGrid>, <Tabs>, <ModalDialog>, <DropdownMenu>, <Kbd>, or <TimelineRow> for timeline cards)`,
          });
        }
      }

      // Rule 5: Positive integer literal tabIndex (> 0) forbidden.
      if (attrName === 'tabIndex' || attrName === 'tabindex') {
        const positives = [];
        if (attr.initializer && ts.isStringLiteral(attr.initializer)) {
          const trimmed = attr.initializer.text.trim();
          if (POSITIVE_INT_STRING_RE.test(trimmed)) {
            positives.push({ value: Number.parseInt(trimmed, 10), node: attr.initializer });
          }
        } else if (attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
          collectPositiveTabIndexLiterals(ts, attr.initializer.expression, positives);
        }
        if (positives.length > 0) {
          violations.push({
            file: filePath,
            line: lineOf(attr),
            rule: 'no-positive-tabindex',
            message: `positive tabIndex (${positives[0].value}) is forbidden (use 0 or -1 to preserve natural DOM tab order)`,
          });
        }
      }

      // Rule 7: Unconditional stopPropagation() in onKeyDown forbidden.
      if (attrName === 'onKeyDown') {
        const hit = findUnconditionalKeydownStop(ts, attr.initializer);
        if (hit) {
          violations.push({
            file: filePath,
            line: lineOf(attr),
            rule: 'no-unconditional-keydown-stop',
            message: `unconditional ${hit.method}() in onKeyDown blocks global/roving keyboard navigation (guard on specific keys or omit)`,
          });
        }
      }
    }
  };

  const visit = (node, interactiveAncestors) => {
    // Rule 3: UI Emoji in JSX text or string/template literals (comments and regex literals are never visited here).
    if (
      ts.isJsxText(node) ||
      ((ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
        !isModuleSpecifierLiteral(ts, node))
    ) {
      const match = UI_EMOJI_PATTERN.exec(node.text);
      if (match) {
        violations.push({
          file: filePath,
          line: lineOf(node),
          rule: 'no-ui-emoji',
          message: `UI Emoji "${match[0]}" is forbidden (use plain text and <HelmxIcon> vector icons)`,
        });
      }
    }

    // Rule 8: Raw global keydown/keyup listeners forbidden in plugin client code.
    if (checkGlobalKeydown && ts.isCallExpression(node)) {
      const callee = unwrapExpr(ts, node.expression);
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'addEventListener') {
        const target = resolveGlobalListenerTarget(ts, callee.expression);
        if (target !== null && node.arguments.length > 0) {
          const firstArg = unwrapExpr(ts, node.arguments[0]);
          if (firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) {
            const eventName = firstArg.text;
            if (eventName === 'keydown' || eventName === 'keyup') {
              const callLine = lineOf(node);
              if (!hasGlobalKeydownOptOut(sourceLines, callLine)) {
                violations.push({
                  file: filePath,
                  line: callLine,
                  rule: 'no-raw-global-keydown-in-plugin',
                  message: `raw global ${target}.addEventListener('${eventName}', ...) in plugin client code is forbidden (use ctx.ui.command + usePluginCommand or container-level onKeyDown)`,
                });
              }
            }
          }
        }
      }
    }

    if (ts.isJsxElement(node)) {
      const tag = ts.isIdentifier(node.openingElement.tagName) ? node.openingElement.tagName.text : null;
      checkOpeningElement(node.openingElement, interactiveAncestors);
      // Visit attribute expressions with an empty interactive ancestor stack (e.g. tooltip/popover props render outside).
      for (const prop of node.openingElement.attributes.properties) {
        prop.forEachChild((child) => visit(child, []));
      }
      const childAncestors =
        tag !== null && INTERACTIVE_ELEMENT_TAGS.has(tag) ? [...interactiveAncestors, tag] : interactiveAncestors;
      for (const child of node.children) {
        visit(child, childAncestors);
      }
      return;
    }

    if (ts.isJsxSelfClosingElement(node)) {
      checkOpeningElement(node, interactiveAncestors);
      for (const prop of node.attributes.properties) {
        prop.forEachChild((child) => visit(child, []));
      }
      return;
    }

    node.forEachChild((child) => visit(child, interactiveAncestors));
  };

  sourceFile.forEachChild((child) => visit(child, []));
  violations.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return { violations };
}

/**
 * Collect business UI TSX files across the repo:
 * - `packages/web/src/**\/*.tsx`
 * - `packages/plugins/src/*\/client/**\/*.tsx`
 * Returns sorted POSIX repo-relative paths.
 */
export function collectSourceUiFiles(repoRoot) {
  const files = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), `${prefix}/${entry.name}`);
      } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
        files.push(`${prefix}/${entry.name}`);
      }
    }
  };

  walk(path.join(repoRoot, 'packages', 'web', 'src'), 'packages/web/src');

  const pluginsSrcDir = path.join(repoRoot, 'packages', 'plugins', 'src');
  let pluginEntries;
  try {
    pluginEntries = readdirSync(pluginsSrcDir, { withFileTypes: true });
  } catch {
    pluginEntries = [];
  }
  for (const entry of pluginEntries) {
    if (!entry.isDirectory()) continue;
    walk(
      path.join(pluginsSrcDir, entry.name, 'client'),
      `packages/plugins/src/${entry.name}/client`,
    );
  }

  return files.sort();
}
