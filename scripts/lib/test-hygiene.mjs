/**
 * Static test-hygiene analysis (TypeScript Compiler API, no new lint dependencies).
 *
 * Covers the statically decidable rules from AGENTS §5:
 *   no-node-test-import        importing/requiring `node:test` (or `node:test/*`) is forbidden;
 *                              all tests run on Vitest (`import ... from 'vitest'`) where global
 *                              60s test/hook/teardown timeouts are enforced by `vitest.config.ts`;
 *   skip-without-reason        skipping a test must carry a non-empty runtime reason string via
 *                              `t.skip('reason')` (or `t.skip(cond, 'reason')`) inside the test
 *                              body; static modifiers (`test.skip`, `it.skip`, `describe.skip`,
 *                              `test.skipIf`, `it.skipIf`, `describe.skipIf`), `{ skip: ... }`
 *                              options (other than `{ skip: false }`), and `t.skip()` with a
 *                              missing/blank/non-string reason are all violations;
 *   suite-timeout-env          assigning to process.env.HELMX_TEST_SUITE_TIMEOUT_MS is forbidden
 *                              (kernel env-registry-races relies on host HELMX_* being stripped;
 *                              injecting it causes false positives);
 *   unsafe-dom-assert          calling assert.equal / strictEqual / deepEqual / deepStrictEqual /
 *                              notDeepEqual / notDeepStrictEqual on DOM nodes / Window is
 *                              forbidden (likewise notEqual / notStrictEqual when both sides are
 *                              DOM nodes), because on failure util.inspect walks the whole
 *                              DOM/React Fiber tree and can hang or OOM;
 *   cross-package-test-helper  relative imports (import/export/import()/import type/require) from
 *                              a test file must not cross package boundaries into another
 *                              package's `test/helpers`; enforced unconditionally with zero exemptions.
 *
 * Recognition scope: named imports of `vitest` (`test`/`it`/`describe`/`beforeEach`/`afterEach`,
 * including `as` aliases) and namespace imports (`import * as v from 'vitest'`). `todo` never
 * executes and is exempt from skip rules. No regex parsing: chained modifiers, aliases, and
 * TestContext skip calls are decided by AST structure.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { hasFlatPluginClient } from './prune-dist.mjs';

const ENV_VAR = 'HELMX_TEST_SUITE_TIMEOUT_MS';
const TEST_SUFFIXES = ['.test.ts', '.test.tsx'];

/**
 * @typedef {'no-node-test-import' | 'skip-without-reason' | 'suite-timeout-env' | 'unsafe-dom-assert' | 'cross-package-test-helper'} HygieneRule
 * @typedef {{ file: string, line: number, rule: HygieneRule, message: string }} HygieneViolation
 * @typedef {{ violations: HygieneViolation[], stats: { testCalls: number, skipCalls: number, todoCalls: number, helperImports: number } }} HygieneReport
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

function isNodeTestSpecifier(specifier) {
  return specifier === 'node:test' || specifier.startsWith('node:test/');
}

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

/** Collect vitest import bindings: testFn (test/it, incl. aliases), describeFn, hookCtxFn (beforeEach/afterEach), namespaces. */
function collectVitestBindings(ts, sourceFile) {
  /** @type {Set<string>} */ const testFn = new Set();
  /** @type {Set<string>} */ const describeFn = new Set();
  /** @type {Set<string>} */ const hookCtxFn = new Set();
  /** @type {Set<string>} */ const namespaces = new Set();
  for (const st of sourceFile.statements) {
    if (!ts.isImportDeclaration(st)) continue;
    const spec = st.moduleSpecifier;
    if (!ts.isStringLiteral(spec) || spec.text !== 'vitest') continue;
    const clause = st.importClause;
    if (!clause || clause.isTypeOnly) continue;
    const nb = clause.namedBindings;
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) {
        if (el.isTypeOnly) continue;
        const imported = (el.propertyName ?? el.name).text;
        if (imported === 'test' || imported === 'it') testFn.add(el.name.text);
        else if (imported === 'describe') describeFn.add(el.name.text);
        else if (imported === 'beforeEach' || imported === 'afterEach') hookCtxFn.add(el.name.text);
      }
    }
    if (nb && ts.isNamespaceImport(nb)) namespaces.add(nb.name.text);
  }
  return { testFn, describeFn, hookCtxFn, namespaces };
}

/** Collect top-level const bindings of the file (identifier → initializer) for shared options/reason resolution. */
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

/** The given property of an options object (PropertyAssignment or ShorthandPropertyAssignment). */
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

/** Resolve an options object literal from test/describe call arguments (inline object or file-local top-level const). */
function resolveOptionsArg(ts, args, consts) {
  for (let index = 1; index < Math.min(args.length, 3); index += 1) {
    const unwrapped = unwrapExpr(ts, args[index]);
    if (!unwrapped) continue;
    if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped;
    if (ts.isIdentifier(unwrapped)) {
      const bound = consts.get(unwrapped.text);
      if (bound && ts.isObjectLiteralExpression(bound)) return bound;
    }
  }
  return undefined;
}

/**
 * Classify the callee of a Vitest CallExpression (`test`, `it`, `describe`, `beforeEach`, `afterEach`
 * and chained modifiers such as `.skip`, `.skipIf`, `.todo`, `.concurrent.skip`, `.each`, `.for`).
 * @param {typeof import('typescript')} ts
 * @param {import('typescript').Expression} callee
 * @param {{ testFn: Set<string>, describeFn: Set<string>, hookCtxFn: Set<string>, namespaces: Set<string> }} bindings
 * @returns {{ family: 'test' | 'describe' | 'hook', mode: 'plain' | 'skip' | 'skipIf' | 'todo', modifiers: string[] } | null}
 */
function classifyVitestCallee(ts, callee, bindings) {
  /** @type {string[]} */
  const props = [];
  let cur = callee;
  while (ts.isPropertyAccessExpression(cur)) {
    props.unshift(cur.name.text);
    cur = cur.expression;
  }
  if (!ts.isIdentifier(cur)) return null;

  /** @type {'test' | 'describe' | 'hook' | null} */
  let family = null;
  /** @type {string[]} */
  let modifiers = props;

  if (bindings.testFn.has(cur.text)) {
    family = 'test';
  } else if (bindings.describeFn.has(cur.text)) {
    family = 'describe';
  } else if (bindings.hookCtxFn.has(cur.text)) {
    family = 'hook';
  } else if (bindings.namespaces.has(cur.text) && props.length >= 1) {
    const head = props[0];
    modifiers = props.slice(1);
    if (head === 'test' || head === 'it') family = 'test';
    else if (head === 'describe') family = 'describe';
    else if (head === 'beforeEach' || head === 'afterEach') family = 'hook';
  }

  if (!family) return null;

  /** @type {'plain' | 'skip' | 'skipIf' | 'todo'} */
  let mode = 'plain';
  if (modifiers.includes('skipIf')) mode = 'skipIf';
  else if (modifiers.includes('skip')) mode = 'skip';
  else if (modifiers.includes('todo')) mode = 'todo';

  return { family, mode, modifiers };
}

/** Whether a parameter's type annotation explicitly marks it as a Vitest TestContext or `{ skip: ... }`. */
function isTestContextTypeNode(ts, typeNode) {
  if (!typeNode) return false;
  if (ts.isTypeReferenceNode(typeNode)) {
    const tn = typeNode.typeName;
    if (ts.isIdentifier(tn) && tn.text === 'TestContext') return true;
    if (ts.isQualifiedName(tn) && tn.right.text === 'TestContext') return true;
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    return typeNode.members.some(
      (m) =>
        (ts.isPropertySignature(m) || ts.isMethodSignature(m)) &&
        m.name &&
        (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) &&
        m.name.text === 'skip',
    );
  }
  if (ts.isIntersectionTypeNode(typeNode) || ts.isUnionTypeNode(typeNode)) {
    return typeNode.types.some((t) => isTestContextTypeNode(ts, t));
  }
  if (ts.isParenthesizedTypeNode(typeNode)) {
    return isTestContextTypeNode(ts, typeNode.type);
  }
  return false;
}

/** Whether an expression statically evaluates to a non-empty skip reason string. */
function isNonEmptyReasonExpr(ts, expr, consts, seen = new Set()) {
  const cur = unwrapExpr(ts, expr);
  if (!cur) return false;
  if (ts.isStringLiteralLike(cur)) return cur.text.trim().length > 0;
  if (ts.isTemplateExpression(cur)) {
    if (cur.head.text.trim().length > 0) return true;
    return cur.templateSpans.some(
      (s) => s.literal.text.trim().length > 0 || isNonEmptyReasonExpr(ts, s.expression, consts, seen),
    );
  }
  if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isNonEmptyReasonExpr(ts, cur.left, consts, seen) || isNonEmptyReasonExpr(ts, cur.right, consts, seen);
  }
  if (ts.isConditionalExpression(cur)) {
    return (
      isNonEmptyReasonExpr(ts, cur.whenTrue, consts, seen) &&
      isNonEmptyReasonExpr(ts, cur.whenFalse, consts, seen)
    );
  }
  if (ts.isIdentifier(cur) && !seen.has(cur.text)) {
    const bound = consts.get(cur.text);
    if (bound) {
      seen.add(cur.text);
      return isNonEmptyReasonExpr(ts, bound, consts, seen);
    }
  }
  return false;
}

function isAssignmentToSuiteEnv(ts, node) {
  if (
    !ts.isBinaryExpression(node) ||
    node.operatorToken.kind < ts.SyntaxKind.FirstAssignment ||
    node.operatorToken.kind > ts.SyntaxKind.LastAssignment
  ) {
    return false;
  }
  const left = node.left;
  let envHost = null;
  if (ts.isPropertyAccessExpression(left) && left.name.text === ENV_VAR) {
    envHost = left.expression;
  } else if (
    ts.isElementAccessExpression(left) &&
    left.argumentExpression &&
    ts.isStringLiteralLike(left.argumentExpression) &&
    left.argumentExpression.text === ENV_VAR
  ) {
    envHost = left.expression;
  }
  return Boolean(
    envHost &&
      ts.isPropertyAccessExpression(envHost) &&
      envHost.name.text === 'env' &&
      ts.isIdentifier(envHost.expression) &&
      envHost.expression.text === 'process',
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
  const bindings = collectVitestBindings(ts, sourceFile);
  const assertBindings = collectAssertBindings(ts, sourceFile);
  const consts = collectTopLevelConsts(ts, sourceFile);
  /** @type {HygieneViolation[]} */
  const violations = [];
  const stats = { testCalls: 0, skipCalls: 0, todoCalls: 0, helperImports: 0 };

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
  const inspectModuleSpecifier = (specifierNode) => {
    if (!specifierNode || !ts.isStringLiteralLike(specifierNode)) return;
    if (isNodeTestSpecifier(specifierNode.text)) {
      violations.push({
        file: filePath,
        line: lineOf(specifierNode),
        rule: 'no-node-test-import',
        message: "node:test is retired; import from 'vitest' instead",
      });
      return;
    }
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
   * @param {Set<string>} activeContextNames lexically scoped TestContext parameter names
   */
  const visit = (node, activeContextNames) => {
    if (ts.isImportDeclaration(node)) {
      inspectModuleSpecifier(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      inspectModuleSpecifier(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      inspectModuleSpecifier(node.argument.literal);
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
        inspectModuleSpecifier(node.arguments[0]);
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

      // Check TestContext `t.skip(...)` before vitest callee classification so a parameter
      // shadowing an imported identifier resolves lexically.
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'skip' &&
        ts.isIdentifier(node.expression.expression) &&
        activeContextNames.has(node.expression.expression.text)
      ) {
        const receiver = node.expression.expression.text;
        stats.skipCalls += 1;
        if (node.arguments.length === 0) {
          violations.push({
            file: filePath,
            line: lineOf(node),
            rule: 'skip-without-reason',
            message: `${receiver}.skip() has no reason: pass a non-empty reason string, e.g. ${receiver}.skip('reason')`,
          });
        } else if (node.arguments.length === 1) {
          if (!isNonEmptyReasonExpr(ts, node.arguments[0], consts)) {
            violations.push({
              file: filePath,
              line: lineOf(node),
              rule: 'skip-without-reason',
              message: `${receiver}.skip(...) requires a non-empty reason string, e.g. ${receiver}.skip('reason')`,
            });
          }
        } else if (!isNonEmptyReasonExpr(ts, node.arguments[1], consts)) {
          violations.push({
            file: filePath,
            line: lineOf(node),
            rule: 'skip-without-reason',
            message: `${receiver}.skip(condition, ...) requires a non-empty reason string as the second argument`,
          });
        }
      } else {
        const cls = classifyVitestCallee(ts, node.expression, bindings);
        if (cls) {
          const isParameterizedFactory = cls.modifiers.includes('each') || cls.modifiers.includes('for');
          if (cls.family !== 'hook') {
            if (cls.mode === 'todo') {
              stats.todoCalls += 1;
            } else if (cls.mode === 'skipIf') {
              stats.skipCalls += 1;
              violations.push({
                file: filePath,
                line: lineOf(node),
                rule: 'skip-without-reason',
                message: `${cls.family}.skipIf(...) cannot attach a runtime skip reason: use if (cond) t.skip('reason') inside the test body instead`,
              });
            } else if (cls.mode === 'skip') {
              stats.skipCalls += 1;
              violations.push({
                file: filePath,
                line: lineOf(node),
                rule: 'skip-without-reason',
                message: `${cls.family}.skip("${namePreview(node)}") cannot attach a runtime skip reason: use t.skip('reason') inside the test body instead`,
              });
            } else {
              if (cls.family === 'test' && !isParameterizedFactory) {
                stats.testCalls += 1;
              }
              const options = resolveOptionsArg(ts, node.arguments, consts);
              const skipProp = findOptionProp(ts, options, 'skip');
              if (skipProp) {
                const init = ts.isPropertyAssignment(skipProp) ? unwrapExpr(ts, skipProp.initializer) : undefined;
                if (!init || init.kind !== ts.SyntaxKind.FalseKeyword) {
                  stats.skipCalls += 1;
                  violations.push({
                    file: filePath,
                    line: lineOf(node),
                    rule: 'skip-without-reason',
                    message: `"${namePreview(node)}" uses { skip: ... } without a Vitest runtime reason: use t.skip('reason') inside the test body instead`,
                  });
                }
              }
            }
          }

          const cbInfo =
            (cls.family === 'test' || cls.family === 'hook') && !cls.modifiers.includes('each')
              ? callbackOf(node)
              : null;
          let nestedContextNames = activeContextNames;
          if (cbInfo) {
            const paramIndex = cls.modifiers.includes('for') ? 1 : 0;
            const param = cbInfo.fn.parameters[paramIndex];
            if (param && ts.isIdentifier(param.name)) {
              nestedContextNames = new Set(activeContextNames);
              nestedContextNames.add(param.name.text);
            }
          }
          node.forEachChild((c) => visit(c, cbInfo && c === cbInfo.raw ? nestedContextNames : activeContextNames));
          return;
        }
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
      let nextContextNames = activeContextNames;
      if (ts.isFunctionLike(node) && node.parameters.length > 0) {
        for (const p of node.parameters) {
          if (ts.isIdentifier(p.name) && isTestContextTypeNode(ts, p.type)) {
            if (nextContextNames === activeContextNames) {
              nextContextNames = new Set(activeContextNames);
            }
            nextContextNames.add(p.name.text);
          }
        }
      }
      scopeStack.push({ domVars: new Map(), domListVars: new Map() });
      try {
        node.forEachChild((c) => visit(c, nextContextNames));
      } finally {
        scopeStack.pop();
      }
      return;
    }
    node.forEachChild((c) => visit(c, activeContextNames));
  };

  sourceFile.forEachChild((n) => visit(n, new Set()));
  violations.sort((a, b) => a.line - b.line);
  return { violations, stats };
}

function walkFiles(dir, prefix, match, files) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      walkFiles(path.join(dir, entry.name), `${prefix}/${entry.name}`, match, files);
    } else if (entry.isFile() && match(entry.name)) {
      files.push(`${prefix}/${entry.name}`);
    }
  }
}

function collectPackageSubdirFiles(repoRoot, subDir, match) {
  const packagesDir = path.join(repoRoot, 'packages');
  let entries;
  try {
    entries = readdirSync(packagesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const e of entries) {
    if (e.isDirectory()) {
      walkFiles(path.join(packagesDir, e.name, subDir), `packages/${e.name}/${subDir}`, match, files);
    }
  }
  return files.sort();
}

/** Collect all test files across the repo (same enumeration scope as scripts/test-suites.mjs: *.test.ts / *.test.tsx under each package's test dir, subdirectories included). */
export function collectAllTestFiles(repoRoot) {
  return collectPackageSubdirFiles(repoRoot, 'test', (name) => TEST_SUFFIXES.some((s) => name.endsWith(s)));
}

/** Collect source stylesheets: every .css under packages/<name>/src (recursive); test fixtures and dist are out of scope. */
export function collectSourceCssFiles(repoRoot) {
  return collectPackageSubdirFiles(repoRoot, 'src', (name) => name.endsWith('.css'));
}

/**
 * Collect business UI TSX files across the repo:
 * - `packages/web/src/**\/*.tsx`
 * - `packages/plugins/src/*\/client/**\/*.tsx`
 * - Flat client entry and adjacent TSX sources under `packages/plugins/src/<plugin>`
 * Returns sorted POSIX repo-relative paths.
 */
export function collectSourceUiFiles(repoRoot) {
  const files = [];
  const isTsx = (name) => name.endsWith('.tsx');
  walkFiles(path.join(repoRoot, 'packages', 'web', 'src'), 'packages/web/src', isTsx, files);
  const pluginsSrcDir = path.join(repoRoot, 'packages', 'plugins', 'src');
  let pluginEntries;
  try {
    pluginEntries = readdirSync(pluginsSrcDir, { withFileTypes: true });
  } catch {
    pluginEntries = [];
  }
  for (const entry of pluginEntries) {
    if (entry.isDirectory()) {
      const source = path.join(pluginsSrcDir, entry.name);
      const relative = `packages/plugins/src/${entry.name}`;
      walkFiles(path.join(source, 'client'), `${relative}/client`, isTsx, files);
      if (hasFlatPluginClient(source)) {
        for (const file of readdirSync(source, { withFileTypes: true })) {
          if (file.isFile() && isTsx(file.name)) files.push(`${relative}/${file.name}`);
        }
      }
    }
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
