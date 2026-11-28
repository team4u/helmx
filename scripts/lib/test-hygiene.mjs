/**
 * Static test-hygiene analysis (TypeScript Compiler API, no new lint dependencies).
 *
 * Covers the statically decidable rules from AGENTS §5:
 *   timeout-missing            every test()/it() call must declare options.timeout explicitly
 *                              (its own options, a shared const options object, or a timeout
 *                              inherited from an outer describe/parent test per node:test
 *                              semantics — any of the three counts as declared);
 *   subtest-timeout-missing    every t.test(...) subtest on a TestContext parameter must declare
 *                              its own explicit options.timeout (parent/default timeouts are not
 *                              a substitute);
 *   skip-without-reason        skip must carry a reason string ({ skip: true }, bare test.skip,
 *                              and skip conditions whose reason cannot be statically confirmed
 *                              are all violations);
 *   suite-timeout-env          assigning to process.env.HELMX_TEST_SUITE_TIMEOUT_MS is forbidden
 *                              (kernel env-registry-races relies on host HELMX_* being stripped;
 *                              injecting it causes false positives);
 *   unsafe-dom-assert          calling assert.equal / strictEqual / deepEqual / deepStrictEqual /
 *                              notDeepEqual / notDeepStrictEqual on DOM nodes / Window is
 *                              forbidden (likewise notEqual / notStrictEqual when both sides are
 *                              DOM nodes), because on failure util.inspect walks the whole
 *                              DOM/React Fiber tree and can hang or OOM;
 *   hook-timeout-missing       a before/beforeEach/after/afterEach hook (named import, namespace
 *                              import, default-import `test.after(...)`, or the TestContext
 *                              `t.after(...)` inside a test callback) must declare options.timeout
 *                              (inline object or file-local top-level const object) whenever its
 *                              callback calls a teardown method, is `async`, contains `await`
 *                              (including inside nested arrows), or is passed as a non-inline
 *                              callback (identifier, property access, or call expression). Hooks
 *                              are NOT covered by the test timeout: a hung hook awaits forever,
 *                              emits no test:fail, and silently kills the whole shard until the
 *                              suite timeout.
 *   cross-package-test-helper  relative imports (import/export/import()/import type/require) from
 *                              a test file must not cross package boundaries into another
 *                              package's `test/helpers`; enforced whole-repo via the per-file
 *                              ratchet in `scripts/lib/hygiene-baseline.json`.
 *
 * Recognition scope: named imports of node:test (test/it/describe/before/beforeEach/after/afterEach,
 * including as aliases), default imports, and namespace imports (import * as nt then
 * nt.test/nt.it/nt.describe/nt.after, including .skip/.todo variants). todo never executes → exempt
 * from every rule; constant skip (a string-literal skip value) never executes → exempt from timeout;
 * conditional skip may execute → timeout still required. The options object may be a shared object
 * bound to a top-level const in the same file (e.g. `const timeout = { timeout: 60_000 } as const`,
 * unwrapping as const). No regex parsing: nested calls, multiline options, and aliases are all
 * decided by AST structure.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';

const ENV_VAR = 'HELMX_TEST_SUITE_TIMEOUT_MS';
const TEST_SUFFIXES = ['.test.ts', '.test.tsx'];

/**
 * @typedef {'timeout-missing' | 'skip-without-reason' | 'suite-timeout-env' | 'unsafe-dom-assert' | 'hook-timeout-missing' | 'subtest-timeout-missing' | 'cross-package-test-helper'} HygieneRule
 * @typedef {{ file: string, line: number, rule: HygieneRule, message: string }} HygieneViolation
 * @typedef {{ violations: HygieneViolation[], stats: { testCalls: number, skipCalls: number, todoCalls: number, subtestCalls: number, hookCalls: number, helperImports: number } }} HygieneReport
 */

const ASSERT_METHODS = new Set([
  'equal',
  'strictEqual',
  'notEqual',
  'notStrictEqual',
  'deepEqual',
  'deepStrictEqual',
  'notDeepEqual',
  'notDeepStrictEqual',
]);
const SINGLE_ARG_DOM_UNSAFE = new Set([
  'equal',
  'strictEqual',
  'deepEqual',
  'deepStrictEqual',
  'notDeepEqual',
  'notDeepStrictEqual',
]);
const BOTH_ARG_DOM_UNSAFE = new Set(['notEqual', 'notStrictEqual']);

const HOOK_NAMES = new Set(['before', 'beforeEach', 'after', 'afterEach']);
/** Methods whose call inside a hook body marks it as a teardown that can await forever. */
const TEARDOWN_METHODS = new Set([
  'close',
  'dispose',
  'stop',
  'kill',
  'terminate',
  'disconnect',
  'quit',
  'destroy',
  'shutdown',
]);
const DOM_RETURNING_METHODS = new Set([
  'querySelector',
  'getElementById',
  'closest',
  'createElement',
  'cloneNode',
]);
const DOM_COLLECTION_METHODS = new Set([
  'querySelectorAll',
  'getElementsByTagName',
  'getElementsByClassName',
]);
const DOM_RETURNING_PROPS = new Set([
  'activeElement',
  'parentElement',
  'parentNode',
  'firstElementChild',
  'lastElementChild',
  'firstChild',
  'lastChild',
  'nextElementSibling',
  'previousElementSibling',
  'documentElement',
  'ownerDocument',
  'defaultView',
]);

/** Collect import bindings of node:assert / node:assert/strict (default, named/aliased, namespace, strict). */
function collectAssertBindings(ts, sourceFile) {
  /** @type {Set<string>} */ const assertObjects = new Set();
  /** @type {Map<string, string>} */ const assertFns = new Map();
  for (const st of sourceFile.statements) {
    if (!ts.isImportDeclaration(st)) continue;
    const spec = st.moduleSpecifier;
    if (!ts.isStringLiteral(spec)) continue;
    if (spec.text !== 'node:assert' && spec.text !== 'node:assert/strict') continue;
    const clause = st.importClause;
    if (!clause) continue;
    if (clause.name) assertObjects.add(clause.name.text);
    const nb = clause.namedBindings;
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) {
        const imported = (el.propertyName ?? el.name).text;
        const local = el.name.text;
        if (imported === 'strict') assertObjects.add(local);
        else if (ASSERT_METHODS.has(imported)) assertFns.set(local, imported);
      }
    }
    if (nb && ts.isNamespaceImport(nb)) assertObjects.add(nb.name.text);
  }
  return { assertObjects, assertFns };
}

function classifyAssertCall(ts, callee, assertBindings) {
  if (ts.isIdentifier(callee)) {
    return assertBindings.assertFns.get(callee.text) ?? null;
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const method = callee.name.text;
    if (!ASSERT_METHODS.has(method)) return null;
    const host = callee.expression;
    if (ts.isIdentifier(host) && assertBindings.assertObjects.has(host.text)) return method;
    if (
      ts.isPropertyAccessExpression(host) &&
      (host.name.text === 'strict' || host.name.text === 'default') &&
      ts.isIdentifier(host.expression) &&
      assertBindings.assertObjects.has(host.expression.text)
    ) {
      return method;
    }
  }
  return null;
}

/** Unwrap parentheses, as / type assertions / satisfies / non-null assertions. */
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

function isDomCollectionExpr(ts, expr, lookupDomListVar) {
  const cur = unwrapExpr(ts, expr);
  if (!cur) return false;
  if (ts.isIdentifier(cur)) return lookupDomListVar(cur.text);
  if (ts.isCallExpression(cur)) {
    const callee = unwrapExpr(ts, cur.expression);
    if (ts.isPropertyAccessExpression(callee) && DOM_COLLECTION_METHODS.has(callee.name.text)) {
      return true;
    }
  }
  return false;
}

function isDomNodeExpr(ts, expr, lookupDomVar, lookupDomListVar) {
  const cur = unwrapExpr(ts, expr);
  if (!cur) return false;
  if (ts.isIdentifier(cur)) {
    return cur.text === 'document' || cur.text === 'window' || lookupDomVar(cur.text);
  }
  if (ts.isCallExpression(cur)) {
    const callee = unwrapExpr(ts, cur.expression);
    if (ts.isPropertyAccessExpression(callee) && DOM_RETURNING_METHODS.has(callee.name.text)) {
      return true;
    }
    return false;
  }
  if (ts.isElementAccessExpression(cur)) {
    return isDomCollectionExpr(ts, cur.expression, lookupDomListVar);
  }
  if (ts.isPropertyAccessExpression(cur)) {
    const prop = cur.name.text;
    if (DOM_RETURNING_PROPS.has(prop)) return true;
    if (prop === 'body' || prop === 'head') {
      const host = unwrapExpr(ts, cur.expression);
      return Boolean(host && ts.isIdentifier(host) && host.text === 'document');
    }
  }
  return false;
}

/** Collect node:test import bindings: testFn (test/it, incl. aliases), describe, hook fns, namespaces. */
function collectTestBindings(ts, sourceFile) {
  /** @type {Set<string>} */ const testFn = new Set();
  /** @type {Set<string>} */ const describeFn = new Set();
  /** @type {Set<string>} */ const hookFn = new Set();
  /** @type {Set<string>} */ const namespaces = new Set();
  for (const st of sourceFile.statements) {
    if (!ts.isImportDeclaration(st)) continue;
    const spec = st.moduleSpecifier;
    if (!ts.isStringLiteral(spec) || spec.text !== 'node:test') continue;
    const clause = st.importClause;
    if (!clause) continue;
    if (clause.name) testFn.add(clause.name.text); // the default export is the test function
    const nb = clause.namedBindings;
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) {
        const imported = (el.propertyName ?? el.name).text; // with an as alias, propertyName is the source name
        if (imported === 'test' || imported === 'it') testFn.add(el.name.text);
        else if (imported === 'describe') describeFn.add(el.name.text);
        else if (HOOK_NAMES.has(imported)) hookFn.add(el.name.text);
      }
    }
    if (nb && ts.isNamespaceImport(nb)) namespaces.add(nb.name.text);
  }
  return { testFn, describeFn, hookFn, namespaces };
}

/**
 * Names of the first parameters of callbacks passed to test/it/describe (and `x.test` subtest)
 * calls: those are the TestContext aliases in scope, so `t.after(...)` / `ctx.afterEach(...)`
 * are recognized structurally (including inside top-level helpers taking `t: TestContext`) rather
 * than by guessing the parameter name.
 */
function collectContextParamNames(ts, sourceFile, bindings) {
  /** @type {Set<string>} */ const names = new Set();
  const isTestCallbackCallee = (callee) => {
    if (classifyCallee(ts, callee, bindings) !== null) return true;
    return (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'test' &&
      ts.isIdentifier(callee.expression) &&
      !bindings.testFn.has(callee.expression.text)
    );
  };
  const visit = (node) => {
    if (ts.isCallExpression(node) && isTestCallbackCallee(node.expression)) {
      const last = node.arguments[node.arguments.length - 1];
      const unwrapped = last ? unwrapExpr(ts, last) : undefined;
      if (unwrapped && ts.isFunctionLike(unwrapped) && unwrapped.parameters[0] && ts.isIdentifier(unwrapped.parameters[0].name)) {
        names.add(unwrapped.parameters[0].name.text);
      }
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return names;
}

/**
 * Classify the callee of a hook CallExpression (before/beforeEach/after/afterEach).
 * @returns {{ kind: string, form: 'named' | 'namespace' | 'default' | 'ctx' } | null}
 */
function classifyHookCall(ts, callee, bindings, ctxNames) {
  if (ts.isIdentifier(callee)) {
    return bindings.hookFn.has(callee.text) ? { kind: callee.text, form: 'named' } : null;
  }
  if (!ts.isPropertyAccessExpression(callee) || !HOOK_NAMES.has(callee.name.text)) return null;
  const receiver = callee.expression;
  const kind = callee.name.text;
  if (ts.isIdentifier(receiver)) {
    if (ctxNames.has(receiver.text)) return { kind, form: 'ctx' };
    if (bindings.testFn.has(receiver.text)) return { kind, form: 'default' }; // default import: test.after(...)
    if (bindings.namespaces.has(receiver.text)) return { kind, form: 'namespace' }; // import * as nt → nt.after(...)
  }
  return null;
}

/** Teardown method names called anywhere inside the hook function (nested arrows included). */
function teardownCallsIn(ts, fnNode) {
  /** @type {Set<string>} */ const found = new Set();
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text;
      if (TEARDOWN_METHODS.has(name)) found.add(name);
    }
    node.forEachChild(visit);
  };
  visit(fnNode);
  return found;
}

/** Whether a function node has the `async` modifier. */
function isAsyncFunction(ts, fnNode) {
  return Boolean(fnNode.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
}

/** Whether any `await` expression appears anywhere inside the hook function (nested arrows included). */
function hasAwaitIn(ts, fnNode) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isAwaitExpression(node)) {
      found = true;
      return;
    }
    node.forEachChild(visit);
  };
  visit(fnNode);
  return found;
}

/** Collect top-level const bindings of the file (identifier → initializer) for shared options object resolution. */
function collectTopLevelConsts(ts, sourceFile) {
  const map = new Map();
  for (const st of sourceFile.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer) map.set(d.name.text, unwrapExpr(ts, d.initializer));
    }
  }
  return map;
}

/** The given property of an options object (PropertyAssignment or ShorthandPropertyAssignment), for timeout/skip decisions. */
function findOptionProp(ts, options, name) {
  for (const p of options?.properties ?? []) {
    if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name) {
      return p;
    }
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) {
      return p;
    }
  }
  return undefined;
}

/** Parse a TypeScript/TSX test file once so callers can share a single AST across hygiene passes. */
export function parseTestSourceFile(ts, filePath, source) {
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKind);
}

/** Resolve options from test/subtest call arguments: use object literals directly; resolve identifiers against top-level consts; treat args[1] as an unresolved options identifier only when args.length >= 3 (otherwise args[1] is the test callback). */
function resolveOptionsArg(ts, args, consts) {
  const maxIndex = Math.min(args.length, 2);
  for (let index = 0; index < maxIndex; index += 1) {
    const a = args[index];
    const unwrapped = unwrapExpr(ts, a);
    if (!unwrapped) continue;
    if (ts.isObjectLiteralExpression(unwrapped)) {
      return { object: unwrapped, unresolvedName: null };
    }
    if (ts.isIdentifier(unwrapped)) {
      const bound = consts.get(unwrapped.text);
      if (bound && ts.isObjectLiteralExpression(bound)) return { object: bound, unresolvedName: null };
      if (index === 0) continue; // dynamic test name identifier, not an options object
      if (index === 1 && args.length < 3) continue; // 2-arg call: args[1] is the callback identifier
      if (bound && ts.isFunctionLike(bound)) continue;
      return { object: undefined, unresolvedName: unwrapped.text };
    }
  }
  return { object: undefined, unresolvedName: null };
}

/**
 * Resolve callback and options object from node:test hook call arguments.
 * Standard signature is `(fn, options?)`; name-first signature is `(nameString, options, fn)` or `(nameString, fn)`.
 * Only an inline object literal or file-local top-level const bound to an object literal counts as options;
 * unresolvable identifiers are NOT accepted as declaring a timeout.
 */
function resolveHookOptionsArg(ts, args, consts) {
  if (args.length === 0) return { callback: undefined, options: undefined };
  const first = unwrapExpr(ts, args[0]);
  const isNameFirst = Boolean(first && ts.isStringLiteralLike(first));
  const callbackRaw = isNameFirst ? (args.length >= 2 ? args[args.length - 1] : undefined) : args[0];
  const optionsRaw = isNameFirst ? (args.length >= 3 ? args[1] : undefined) : args[1];
  const callback = callbackRaw ? unwrapExpr(ts, callbackRaw) : undefined;
  let options;
  if (optionsRaw) {
    const unwrapped = unwrapExpr(ts, optionsRaw);
    if (unwrapped && ts.isObjectLiteralExpression(unwrapped)) {
      options = unwrapped;
    } else if (unwrapped && ts.isIdentifier(unwrapped)) {
      const bound = consts.get(unwrapped.text);
      if (bound && ts.isObjectLiteralExpression(bound)) options = bound;
    }
  }
  return { callback, options };
}

/**
 * Classify the callee of a CallExpression: the test/it or describe family.
 * @param {typeof import('typescript')} ts
 * @param {import('typescript').Expression} callee
 * @param {{ testFn: Set<string>, describeFn: Set<string>, hookFn: Set<string>, namespaces: Set<string> }} bindings
 * @returns {{ family: 'test' | 'describe', mode: 'plain' | 'skip' | 'todo' } | null}
 */
function classifyCallee(ts, callee, bindings) {
  /**
   * @param {string} ident
   * @returns {{ family: 'test' | 'describe', mode: 'plain' } | null}
   */
  const check = (ident) => {
    if (bindings.testFn.has(ident)) return { family: 'test', mode: 'plain' };
    if (bindings.describeFn.has(ident)) return { family: 'describe', mode: 'plain' };
    return null;
  };
  if (ts.isIdentifier(callee)) return check(callee.text);
  if (ts.isPropertyAccessExpression(callee)) {
    /** @type {'plain' | 'skip' | 'todo'} */
    let mode = 'plain';
    /** @type {import('typescript').Expression} */
    let base = callee;
    const prop = callee.name.text;
    if (prop === 'skip' || prop === 'todo') {
      mode = prop;
      base = callee.expression;
    }
    if (ts.isIdentifier(base)) {
      const r = check(base.text);
      if (r) return { family: r.family, mode };
      return null; // t.skip(...) / t.test(...) are handled via lexical TestContext tracking
    }
    // namespace imports: nt.test(...) / nt.it(...) / nt.describe(...) and their .skip/.todo variants
    if (
      ts.isPropertyAccessExpression(base) &&
      ts.isIdentifier(base.expression) &&
      bindings.namespaces.has(base.expression.text)
    ) {
      const inner = base.name.text;
      if (inner === 'test' || inner === 'it') return { family: 'test', mode };
      if (inner === 'describe') return { family: 'describe', mode };
    }
    return null;
  }
  return null;
}

/**
 * Static analysis of a skip value.
 * @returns {{ hasReason: boolean, mayExecute: boolean }}
 *   hasReason: whether skip, when in effect, carries a string reason (a false literal does
 *   not trigger skip and counts as harmless);
 *   mayExecute: whether the test has any path that executes (false for constant skip).
 */
function analyzeSkipValue(ts, expr) {
  expr = unwrapExpr(ts, expr);
  if (!expr) return { hasReason: false, mayExecute: true };
  if (ts.isStringLiteralLike(expr)) return { hasReason: true, mayExecute: false };
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return { hasReason: true, mayExecute: true };
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return { hasReason: false, mayExecute: false };
  if (ts.isConditionalExpression(expr)) {
    const a = analyzeSkipValue(ts, expr.whenTrue);
    const b = analyzeSkipValue(ts, expr.whenFalse);
    return { hasReason: a.hasReason && b.hasReason, mayExecute: a.mayExecute || b.mayExecute };
  }
  // Identifier / other expressions: could be a boolean condition (no reason) or a reason
  // string; statically unconfirmable → report the violation honestly.
  return { hasReason: false, mayExecute: true };
}

function isAssignmentToSuiteEnv(ts, node) {
  return (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
    ts.isPropertyAccessExpression(node.left) &&
    node.left.name.text === ENV_VAR &&
    ts.isPropertyAccessExpression(node.left.expression) &&
    node.left.expression.name.text === 'env' &&
    ts.isIdentifier(node.left.expression.expression) &&
    node.left.expression.expression.text === 'process'
  );
}

/**
 * Analyze a single test source file.
 * @param {typeof import('typescript')} ts
 * @param {string} filePath display / repo-relative path
 * @param {string} source source text
 * @param {import('typescript').SourceFile} [existingSourceFile]
 * @returns {HygieneReport}
 */
export function analyzeTestSource(ts, filePath, source, existingSourceFile = undefined) {
  const sourceFile = existingSourceFile ?? parseTestSourceFile(ts, filePath, source);
  const bindings = collectTestBindings(ts, sourceFile);
  const ctxNames = collectContextParamNames(ts, sourceFile, bindings);
  const assertBindings = collectAssertBindings(ts, sourceFile);
  const consts = collectTopLevelConsts(ts, sourceFile);
  /** @type {HygieneViolation[]} */
  const violations = [];
  const stats = { testCalls: 0, skipCalls: 0, todoCalls: 0, subtestCalls: 0, hookCalls: 0, helperImports: 0 };

  const scopeStack = [{ domVars: new Map(), domListVars: new Map() }];
  const lookupScope = (kind, name) => {
    for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
      if (scopeStack[i][kind].has(name)) return scopeStack[i][kind].get(name);
    }
    return false;
  };
  const lookupDomVar = (name) => lookupScope('domVars', name);
  const lookupDomListVar = (name) => lookupScope('domListVars', name);
  const assignScope = (kind, name, value) => {
    for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
      if (scopeStack[i][kind].has(name)) {
        scopeStack[i][kind].set(name, value);
        return;
      }
    }
    scopeStack[scopeStack.length - 1][kind].set(name, value);
  };
  const isScopeNode = (node) =>
    ts.isBlock(node) ||
    ts.isFunctionLike(node) ||
    ts.isForStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isForInStatement(node);

  const lineOf = (node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const namePreview = (call) => {
    const first = call.arguments[0];
    if (first && ts.isStringLiteralLike(first)) return first.text.slice(0, 40);
    return '<unnamed>';
  };
  const callbackOf = (call) => {
    for (let index = call.arguments.length - 1; index >= 0; index -= 1) {
      const candidate = unwrapExpr(ts, call.arguments[index]);
      if (candidate && ts.isFunctionLike(candidate)) return { raw: call.arguments[index], fn: candidate };
    }
    return null;
  };
  const inspectHelperImport = (specifierNode) => {
    if (!specifierNode || !ts.isStringLiteralLike(specifierNode)) return;
    if (!isCrossPackageTestHelperImport(filePath, specifierNode.text)) return;
    stats.helperImports += 1;
    violations.push({
      file: filePath,
      line: lineOf(specifierNode),
      rule: 'cross-package-test-helper',
      message: `relative test helper import crosses package boundary: ${specifierNode.text}; move reusable helpers to @helmx/test-kit or keep package-specific fixtures local`,
    });
  };

  /**
   * @param {import('typescript').Node} node
   * @param {boolean} inheritedTimeout whether a timeout declared by an outer describe/parent test covers this call
   * @param {Set<string>} activeContextNames lexically scoped TestContext parameter names (from enclosing test/it/t.test callbacks)
   */
  const visit = (node, inheritedTimeout, activeContextNames) => {
    if (ts.isImportDeclaration(node)) {
      inspectHelperImport(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      inspectHelperImport(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      inspectHelperImport(node.argument.literal);
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const top = scopeStack[scopeStack.length - 1];
      const isDom = node.initializer
        ? isDomNodeExpr(ts, node.initializer, lookupDomVar, lookupDomListVar)
        : false;
      const isList = node.initializer
        ? isDomCollectionExpr(ts, node.initializer, lookupDomListVar)
        : false;
      top.domVars.set(node.name.text, isDom);
      top.domListVars.set(node.name.text, isList);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      assignScope('domVars', node.left.text, isDomNodeExpr(ts, node.right, lookupDomVar, lookupDomListVar));
      assignScope('domListVars', node.left.text, isDomCollectionExpr(ts, node.right, lookupDomListVar));
    }

    if (ts.isCallExpression(node)) {
      if (
        node.arguments[0] &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        inspectHelperImport(node.arguments[0]);
      }

      const assertMethod = classifyAssertCall(ts, node.expression, assertBindings);
      if (assertMethod && node.arguments.length >= 2) {
        const leftIsDom = isDomNodeExpr(ts, node.arguments[0], lookupDomVar, lookupDomListVar);
        const rightIsDom = isDomNodeExpr(ts, node.arguments[1], lookupDomVar, lookupDomListVar);
        const unsafe = SINGLE_ARG_DOM_UNSAFE.has(assertMethod)
          ? leftIsDom || rightIsDom
          : BOTH_ARG_DOM_UNSAFE.has(assertMethod) && leftIsDom && rightIsDom;
        if (unsafe) {
          violations.push({
            file: filePath,
            line: lineOf(node),
            rule: 'unsafe-dom-assert',
            message: `assert.${assertMethod}(...) must not be called on DOM/Window nodes (on failure util.inspect walks the DOM/Fiber tree and can hang or OOM); use assert.ok(el === null, ...) or assert.ok(a === b, ...) instead`,
          });
        }
      }

      const hook = classifyHookCall(ts, node.expression, bindings, ctxNames);
      if (hook) {
        stats.hookCalls += 1;
        const { callback, options } = resolveHookOptionsArg(ts, node.arguments, consts);
        if (callback) {
          const isInlineFn = ts.isFunctionLike(callback);
          const teardown = isInlineFn ? teardownCallsIn(ts, callback) : new Set();
          const isAsync = isInlineFn && isAsyncFunction(ts, callback);
          const hasAwait = isInlineFn && hasAwaitIn(ts, callback);
          const needsTimeout = !isInlineFn || teardown.size > 0 || isAsync || hasAwait;
          if (needsTimeout && !findOptionProp(ts, options, 'timeout')) {
            const message = !isInlineFn
              ? `${hook.kind}(...) hook passes a non-inline callback without a timeout: hooks are not covered by the test timeout and external callbacks cannot be verified synchronous; pass { timeout: 60_000 }`
              : teardown.size > 0
                ? `${hook.kind}(...) hook awaits teardown (${[...teardown].join('/')}) but declares no timeout: hooks are not covered by the test timeout, so a hung cleanup never emits test:fail and silently kills the whole shard; pass { timeout: 60_000 }`
                : `${hook.kind}(...) async hook declares no timeout: hooks are not covered by the test timeout, so a hung async hook never emits test:fail and silently kills the whole shard; pass { timeout: 60_000 }`;
            violations.push({
              file: filePath,
              line: lineOf(node),
              rule: 'hook-timeout-missing',
              message,
            });
          }
        }
      }

      const cls = classifyCallee(ts, node.expression, bindings);
      const isSubtestCall =
        !cls &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'test' &&
        ts.isIdentifier(node.expression.expression) &&
        activeContextNames.has(node.expression.expression.text);
      if (cls || isSubtestCall) {
        const { object: options, unresolvedName } = resolveOptionsArg(ts, node.arguments, consts);
        const timeoutProp = findOptionProp(ts, options, 'timeout');
        const skipProp = findOptionProp(ts, options, 'skip');
        const hasTimeout = Boolean(timeoutProp) || unresolvedName !== null;

        if (isSubtestCall) {
          stats.subtestCalls += 1;
          if (!hasTimeout) {
            violations.push({
              file: filePath,
              line: lineOf(node),
              rule: 'subtest-timeout-missing',
              message: `t.test("${namePreview(node)}") must declare an explicit { timeout: ... } option; parent/default timeouts are not a substitute`,
            });
          }
        } else if (cls.family === 'describe') {
          if (cls.mode === 'skip' && !(skipProp && analyzeSkipProp(skipProp).hasReason)) {
            violations.push({
              file: filePath,
              line: lineOf(node),
              rule: 'skip-without-reason',
              message: `describe.skip("${namePreview(node)}") has no reason: declare { skip: 'reason' } in the options`,
            });
          }
        } else if (cls.mode === 'todo') {
          stats.todoCalls += 1; // todo never executes; exempt from every rule
        } else if (cls.mode === 'skip') {
          stats.skipCalls += 1;
          const value = skipProp ? analyzeSkipProp(skipProp) : undefined;
          if (!value?.hasReason) {
            violations.push({
              file: filePath,
              line: lineOf(node),
              rule: 'skip-without-reason',
              message: `test.skip("${namePreview(node)}") has no reason: declare { skip: 'reason' } in the options`,
            });
          }
        } else {
          stats.testCalls += 1;
          const skipAnalysis = skipProp ? analyzeSkipProp(skipProp) : { hasReason: true, mayExecute: true };
          if (!skipAnalysis.hasReason) {
            violations.push({
              file: filePath,
              line: lineOf(node),
              rule: 'skip-without-reason',
              message: `"${namePreview(node)}" skips without a reason: use { skip: 'reason' } or the conditional form 'reason' : false`,
            });
          }
          if (skipAnalysis.mayExecute && !hasTimeout && !inheritedTimeout) {
            violations.push({
              file: filePath,
              line: lineOf(node),
              rule: 'timeout-missing',
              message: `"${namePreview(node)}" lacks an explicit timeout (its own options, a shared const object, or an outer describe all count; the runner default is only 20s)`,
            });
          }
        }

        const cbInfo = isSubtestCall || cls?.family === 'test' ? callbackOf(node) : null;
        let nestedContextNames = activeContextNames;
        if (cbInfo && cbInfo.fn.parameters[0] && ts.isIdentifier(cbInfo.fn.parameters[0].name)) {
          nestedContextNames = new Set(activeContextNames);
          nestedContextNames.add(cbInfo.fn.parameters[0].name.text);
        }
        // node:test semantics: nested test()/it() inherit parent timeout (while t.test() always requires its own).
        const nextInheritedTimeout = inheritedTimeout || Boolean(hasTimeout);
        node.forEachChild((c) => visit(c, nextInheritedTimeout, cbInfo && c === cbInfo.raw ? nestedContextNames : activeContextNames));
        return;
      }
    }
    if (isAssignmentToSuiteEnv(ts, node)) {
      violations.push({
        file: filePath,
        line: lineOf(node),
        rule: 'suite-timeout-env',
        message: `assigning to process.env.${ENV_VAR} is forbidden (kernel env-registry-races relies on host HELMX_* being stripped; injecting it causes false positives)`,
      });
    }
    if (isScopeNode(node)) {
      scopeStack.push({ domVars: new Map(), domListVars: new Map() });
      try {
        node.forEachChild((c) => visit(c, inheritedTimeout, activeContextNames));
      } finally {
        scopeStack.pop();
      }
      return;
    }
    node.forEachChild((c) => visit(c, inheritedTimeout, activeContextNames));
  };

  /** skip property → { hasReason, mayExecute } (reuses analyzeSkipValue inside the closure). */
  function analyzeSkipProp(prop) {
    if (ts.isPropertyAssignment(prop)) return analyzeSkipValue(ts, prop.initializer);
    return { hasReason: false, mayExecute: true };
  }

  sourceFile.forEachChild((n) => visit(n, false, new Set()));
  violations.sort((a, b) => a.line - b.line);
  return { violations, stats };
}

/**
 * Apply the per-file `cross-package-test-helper` ratchet to a file's raw hygiene violations.
 * When count <= allowed, legacy occurrences are grandfathered; when count > allowed, all
 * occurrences in that file are reported so any newly added cross-package helper import fails.
 *
 * @param {string} filePath
 * @param {HygieneViolation[]} violations
 * @param {Record<string, number>} baselineMap
 * @returns {{ violations: HygieneViolation[], crossHelperCount: number, allowed: number, tighterBy: number }}
 */
export function applyCrossHelperBaseline(filePath, violations, baselineMap) {
  const posixRel = toPosixPath(filePath);
  const allowed = baselineMap[posixRel] ?? 0;
  /** @type {HygieneViolation[]} */ const crossHelper = [];
  /** @type {HygieneViolation[]} */ const other = [];
  for (const v of violations) {
    if (v.rule === 'cross-package-test-helper') crossHelper.push(v);
    else other.push(v);
  }
  if (crossHelper.length <= allowed) {
    return {
      violations: other,
      crossHelperCount: crossHelper.length,
      allowed,
      tighterBy: allowed - crossHelper.length,
    };
  }
  const reportedCross =
    allowed > 0
      ? crossHelper.map((v) => ({
          ...v,
          message: `${v.message} (baseline allows ${allowed}, found ${crossHelper.length})`,
        }))
      : crossHelper;
  return {
    violations: [...other, ...reportedCross].sort((a, b) => a.line - b.line),
    crossHelperCount: crossHelper.length,
    allowed,
    tighterBy: 0,
  };
}

/** Collect all test files across the repo (same enumeration scope as scripts/test-suites.mjs: *.test.ts / *.test.tsx under each package's test dir, subdirectories included). */
export function collectAllTestFiles(repoRoot) {
  const packagesDir = path.join(repoRoot, 'packages');
  let entries;
  try {
    entries = readdirSync(packagesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  const walkTestDir = (dir, prefix) => {
    let testEntries;
    try {
      testEntries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const f of testEntries) {
      if (f.isFile() && TEST_SUFFIXES.some((s) => f.name.endsWith(s))) {
        files.push(`${prefix}/${f.name}`);
      } else if (f.isDirectory()) {
        walkTestDir(path.join(dir, f.name), `${prefix}/${f.name}`);
      }
    }
  };
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    walkTestDir(path.join(packagesDir, e.name, 'test'), `packages/${e.name}/test`);
  }
  return files.sort();
}

/** Convert OS path separators to POSIX forward slashes for git/regex path matching. */
export function toPosixPath(filePath) {
  return filePath.replace(/\\/g, '/');
}

/**
 * Resolve an explicit `--files` path against `cwd` and return its POSIX repo-relative path,
 * or `null` if it resolves to the repo root itself or outside `repoRoot`.
 */
export function resolveInRepoRelativePath(repoRoot, filePath, cwd = repoRoot, pathImpl = path) {
  const abs = pathImpl.resolve(cwd, filePath);
  const rawRel = pathImpl.relative(repoRoot, abs);
  const rel = toPosixPath(rawRel);
  if (rel === '' || rel === '..' || rel.startsWith('../') || pathImpl.isAbsolute(rawRel)) {
    return null;
  }
  return rel;
}

/** Extract the package directory name from a repo-relative test path (POSIX or Windows separators). */
export function packageOfTestPath(rel) {
  const match = /^packages\/([^/]+)\/test(?:\/|$)/.exec(toPosixPath(rel));
  return match?.[1] ?? null;
}

/** Whether a relative import specifier from a test file reaches another package's `test/helpers`. */
export function isCrossPackageTestHelperImport(rel, specifier) {
  if (!specifier.startsWith('.')) return false;
  const posixRel = toPosixPath(rel);
  const fromPackage = packageOfTestPath(posixRel);
  if (!fromPackage) return false;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(posixRel), toPosixPath(specifier)));
  const match = /^packages\/([^/]+)\/test\/helpers(?:\/|\.|$)/.exec(resolved);
  return match !== null && match[1] !== fromPackage;
}

/** Whether a repo-root-relative path counts as a test file for this tool. */
export function isTestFilePath(file) {
  return TEST_SUFFIXES.some((s) => file.endsWith(s));
}
