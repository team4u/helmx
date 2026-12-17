/**
 * dsl/worker-source.ts — Deterministic VM worker source (inline JS for Worker threads, eval: true).
 *
 * Host TypeScript (`boundary.ts`) remains the single source of truth for option & schema rules;
 * this module mirrors `assertBoundarySafe` (`checkBoundary`) before IPC so non-JSON values produce
 * consistent `WorkflowRuntimeError`-compatible messages rather than raw `DataCloneError`.
 * Provides terminability via worker_threads, a single root VM context with `DETERMINISM_PRELUDE`,
 * stable tree coordinates via AsyncLocalStorage, and `parallel`/`pipeline`/nested `workflow()`.
 */
import {
  checkJsonBudget, MAX_PROGRESS_BYTES, MAX_PROGRESS_ENTRIES, MAX_PROGRESS_LINE_BYTES, MAX_WORKER_MESSAGE_BYTES,
  MAX_WORKER_PENDING_CALLS, MAX_WORKER_TRANSFER_BYTES, MAX_WORKFLOW_PHASES, WORKFLOW_BUDGET_EXCEEDED,
} from '../budgets.js'
import { DETERMINISM_PRELUDE } from './meta.js'

/** Root workflow is depth 0; nested workflow() may nest up to 2 levels deep (0 -> 1 -> 2). */
export const MAX_WORKFLOW_NESTING_DEPTH = 2

export function buildWorkerSource(): string {
  return `"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");
const { AsyncLocalStorage } = require("node:async_hooks");

const port = parentPort;
const ITEM_CAP = workerData.itemCap;
const PRELUDE = ${JSON.stringify(DETERMINISM_PRELUDE)};
const MAX_NESTING = ${MAX_WORKFLOW_NESTING_DEPTH};
const journalCtx = new AsyncLocalStorage();
const checkJsonBudget = ${checkJsonBudget.toString()};
const MESSAGE_BYTES = ${MAX_WORKER_MESSAGE_BYTES};
const PROGRESS_LINE_BYTES = ${MAX_PROGRESS_LINE_BYTES};
let progressBytes = 0, progressEntries = 0, sentBytes = 0;
let budgetError;
function failBudget(reason) {
  if (budgetError === undefined) {
    budgetError = new Error("[${WORKFLOW_BUDGET_EXCEEDED}] " + reason);
    budgetError.workflowFatal = true;
    progressQueue = [];
    port.postMessage(JSON.stringify({ type: "error", message: budgetError.message }));
  }
  throw budgetError;
}
function encode(value, limit, label) {
  const fail = () => failBudget(label + " exceeds " + limit + " bytes or maximum JSON depth");
  checkJsonBudget(value, limit, fail);
  const json = JSON.stringify(value);
  if (json !== undefined && Buffer.byteLength(json) > limit) fail();
  return json;
}
function send(message) {
  if (budgetError !== undefined) throw budgetError;
  const encoded = encode(message, MESSAGE_BYTES, "worker message");
  sentBytes += Buffer.byteLength(encoded);
  if (sentBytes > ${MAX_WORKER_TRANSFER_BYTES}) failBudget("worker outbound message budget exhausted");
  port.postMessage(encoded);
}
function nextPhase() {
  if (nextPhaseIndex >= ${MAX_WORKFLOW_PHASES}) failBudget("worker phase limit exceeded");
  return nextPhaseIndex++;
}

let nextCallId = 1, nextPhaseIndex = 0, nestedCount = 0;
const pendingCalls = new Map();
let progressQueue = [], flushTimer = null;
let realmObjectPrototype = null, realmNewArray = null, realmPush = null, realmParse = null, realmContext = null;

function flushProgress() {
  if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null; }
  if (progressQueue.length === 0) return;
  const entries = progressQueue;
  progressQueue = [];
  send({ type: "progress", entries });
}

function emit(entry) {
  if (budgetError !== undefined) throw budgetError;
  const text = entry.type === "workflow_phase" ? entry.title : entry.message;
  if (text.length > PROGRESS_LINE_BYTES) failBudget("worker progress entry exceeds " + PROGRESS_LINE_BYTES + " bytes");
  const bytes = Buffer.byteLength(text);
  progressBytes += bytes;
  if (bytes > PROGRESS_LINE_BYTES || ++progressEntries > ${MAX_PROGRESS_ENTRIES} || progressBytes > ${MAX_PROGRESS_BYTES}) {
    failBudget("worker progress budget exceeded (" + PROGRESS_LINE_BYTES + " bytes per entry, ${MAX_PROGRESS_BYTES} total bytes, ${MAX_PROGRESS_ENTRIES} entries)");
  }
  progressQueue.push(entry);
  if (flushTimer === null) flushTimer = setTimeout(() => {
    try { flushProgress(); } catch (error) { reportError(error); }
  }, 0);
}

function callHost(method, payload) {
  flushProgress();
  if (pendingCalls.size >= ${MAX_WORKER_PENDING_CALLS}) failBudget("too many outstanding worker calls (${MAX_WORKER_PENDING_CALLS})");
  const callId = nextCallId++;
  checkBoundary(payload, method + " call", true, undefined, true);
  send({ type: "call", callId, method, payload });
  return new Promise((resolve, reject) => { pendingCalls.set(callId, { resolve, reject }); });
}

port.on("message", (msg) => {
  if (!msg || msg.type !== "response") return;
  const waiter = pendingCalls.get(msg.callId);
  if (!waiter) return;
  pendingCalls.delete(msg.callId);
  if (msg.ok) { waiter.resolve(msg.value); return; }
  const err = new Error(msg.error || "The workflow host rejected the call.");
  if (msg.fatal) err.workflowFatal = true;
  waiter.reject(err);
});

const isFatal = (e) => !!(e && typeof e === "object" && e.workflowFatal === true);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const toRealmValue = (v) => (v === undefined || v === null || typeof v !== "object" ? v : realmParse(JSON.stringify(v)));
const toRealmArray = (items) => { const arr = realmNewArray(); for (let i = 0; i < items.length; i++) realmPush(arr, items[i]); return arr; };
const boundaryError = (what, path) => new Error("Cannot pass " + what + " across the workflow VM boundary (at " + path + ").");

function assertPlainObj(v, path) {
  const proto = Object.getPrototypeOf(v);
  if (proto !== null && proto !== realmObjectPrototype && proto !== Object.prototype) throw boundaryError("a non-plain object", path);
  if (Object.getOwnPropertySymbols(v).length > 0) throw boundaryError("an object with symbol keys", path);
}

const BAD_PRIMITIVES = { bigint: "a BigInt", symbol: "a symbol", function: "a function" };

function checkBoundary(value, path, allowRootUndefined, seen, allowOptionalFields = false) {
  if (seen === undefined) checkJsonBudget(value, MESSAGE_BYTES, () => failBudget("boundary value exceeds message size or depth budget"));
  if (value === null) return value;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return value;
  if (kind === "number") { if (!Number.isFinite(value)) throw boundaryError("a non-finite number", path); return value; }
  if (kind === "undefined") { if (allowRootUndefined) return value; throw boundaryError("undefined", path); }
  if (kind !== "object") throw boundaryError(BAD_PRIMITIVES[kind] || "a " + kind, path);
  const visited = seen || new Set();
  if (visited.has(value)) throw boundaryError("a circular structure", path);
  visited.add(value);
  if (Object.getOwnPropertySymbols(value).length > 0) throw boundaryError("an object with symbol keys", path);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) throw boundaryError("a sparse array", path + "[" + i + "]");
      checkBoundary(value[i], path + "[" + i + "]", false, visited, allowOptionalFields);
    }
  } else {
    assertPlainObj(value, path);
    for (const [key, entry] of Object.entries(value)) checkBoundary(entry, path + "." + key, allowOptionalFields, visited, allowOptionalFields);
  }
  visited.delete(value);
  return value;
}

function checkCallOptionsBoundary(rawOpts, optsPath, allowKeysWithUndefined) {
  if (!isObj(rawOpts)) return;
  assertPlainObj(rawOpts, optsPath);
  for (const [key, entry] of Object.entries(rawOpts)) {
    if (entry === undefined && allowKeysWithUndefined) continue;
    checkBoundary(entry, optsPath + "." + key, false);
  }
}

function describe(v) {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && typeof v.message === "string" && typeof v.stack === "string") return v.message;
  try { const j = encode(v, PROGRESS_LINE_BYTES, "log value"); if (j !== undefined) return j; } catch (error) { if (isFatal(error)) throw error; }
  return String(v);
}

function toList(value, what) {
  if (!Array.isArray(value)) throw new Error(what + " expects an array.");
  const len = value.length >>> 0;
  if (len > ITEM_CAP) throw new Error(what + " was given " + len + " items, over the limit of " + ITEM_CAP + ".");
  const out = [];
  for (let i = 0; i < len; i++) out.push(value[i]);
  return out;
}

const REF_KEYS = ["name", "script", "scriptPath", "skill"];

function parseWorkflowRef(nameOrRef) {
  if (typeof nameOrRef === "string") {
    if (nameOrRef.trim() === "") throw new Error("workflow(nameOrRef) expects a non-empty name.");
    return { ref: { name: nameOrRef }, label: nameOrRef };
  }
  if (!isObj(nameOrRef)) {
    throw new Error("workflow(nameOrRef) expects a saved workflow name or { name | script | scriptPath | skill }.");
  }
  assertPlainObj(nameOrRef, "workflow() ref");
  for (const k of Object.keys(nameOrRef)) {
    if (!REF_KEYS.includes(k)) throw new Error("workflow({ ... }) contains unknown key '" + k + "' (allowed: name, script, scriptPath, skill).");
  }
  const present = REF_KEYS.filter((k) => nameOrRef[k] !== undefined);
  if (present.length === 0) throw new Error("workflow({ ... }) expects exactly one of \`name\`, \`script\`, \`scriptPath\`, or \`skill\`.");
  if (present.length > 1) throw new Error("workflow({ ... }) accepts only one of \`name\`, \`script\`, \`scriptPath\`, or \`skill\` (mutually exclusive).");
  const key = present[0];
  if (key !== "skill") {
    const val = nameOrRef[key];
    if (typeof val !== "string" || val.trim() === "") throw new Error("workflow({ " + key + " }) expects a non-empty string.");
    return { ref: { [key]: val }, label: key === "script" ? "inline" : val };
  }
  const sk = nameOrRef.skill;
  if (!isObj(sk)) throw new Error("workflow({ skill }) expects a { skillId, path } object.");
  assertPlainObj(sk, "workflow() ref.skill");
  for (const k of Object.keys(sk)) {
    if (k !== "skillId" && k !== "path") throw new Error("workflow({ skill }) contains unknown key '" + k + "' (only skillId and path are allowed).");
  }
  if (typeof sk.skillId !== "string" || sk.skillId.trim() === "" || typeof sk.path !== "string" || sk.path.trim() === "") {
    throw new Error("workflow({ skill }) expects non-empty string \`skillId\` and \`path\`.");
  }
  return { ref: { skill: { skillId: sk.skillId, path: sk.path } }, label: sk.skillId + "/" + sk.path };
}

function makeScope(name, depth, rootPath) {
  const scope = {
    rootPath, path: rootPath, nextJournalCallIndex: 0, nextChildIndex: 0,
    name, depth, prefix: name === undefined ? "" : "\\u25b8 " + name,
    ambientPhaseIndex: undefined, ambientPhaseTitle: undefined, phaseIndexByTitle: new Map(),
  };
  const activeState = () => {
    const active = journalCtx.getStore();
    return active && active.rootPath === scope.rootPath ? active.state : scope;
  };
  const scopedTitle = (title) => (scope.prefix === "" ? title : title === undefined ? scope.prefix : scope.prefix + " \\u203a " + title);
  const definePhase = (title) => {
    let idx = scope.phaseIndexByTitle.get(title);
    if (idx !== undefined) return idx;
    if (title.length > PROGRESS_LINE_BYTES) failBudget("worker phase title exceeds its budget");
    idx = nextPhase();
    scope.phaseIndexByTitle.set(title, idx);
    emit({ type: "workflow_phase", index: idx, title: scopedTitle(title) });
    return idx;
  };
  const callMeta = (opts) => {
    const explicit = isObj(opts) ? opts.phase : undefined;
    const ph = typeof explicit === "string" && explicit.trim() !== ""
      ? { phaseIndex: definePhase(explicit), phaseTitle: scopedTitle(explicit) }
      : { phaseIndex: scope.ambientPhaseIndex, phaseTitle: scope.ambientPhaseTitle };
    return { ambientPhaseIndex: ph.phaseIndex, ambientPhaseTitle: ph.phaseTitle, scopePrefix: scope.prefix };
  };
  const log = (message) => emit({ type: "workflow_log", message: (scope.prefix === "" ? "" : scope.prefix + ": ") + describe(message) });
  const writeConsole = function () {
    const parts = [];
    let chars = 0;
    for (let i = 0; i < arguments.length; i++) {
      const part = describe(arguments[i]);
      chars += part.length + 1;
      if (chars > PROGRESS_LINE_BYTES) failBudget("worker console entry exceeds its budget");
      parts.push(part);
    }
    log(parts.join(" "));
  };

  async function invokeAgent(prompt, opts, withMeta, goalMode) {
    if (isObj(opts)) {
      if (opts.schema !== undefined && typeof opts.schema === "object" && opts.schema !== null) {
        checkBoundary(opts.schema, "agent() opts.schema", false);
      }
      checkCallOptionsBoundary(opts, goalMode ? "goal() spec" : "agent() opts", true);
    }
    const st = activeState();
    return toRealmValue(await callHost("agent", {
      workflowRootPath: scope.rootPath, scopePath: st.path, scopeCallIndex: st.nextJournalCallIndex++,
      prompt, opts, ...(withMeta ? { withMeta: true } : {}), ...(goalMode ? { goalMode: true } : {}),
      ...callMeta(opts),
    }));
  }

  async function invokeAction(actionId, input, opts, withMeta) {
    if (input !== undefined) checkBoundary(input, "action('" + String(actionId) + "') input", false);
    checkCallOptionsBoundary(opts, withMeta ? "action.withMeta() opts" : "action() opts", true);
    const st = activeState();
    return toRealmValue(await callHost("action", {
      scopePath: st.path, scopeCallIndex: st.nextJournalCallIndex++,
      actionId, input, opts, ...(withMeta ? { withMeta: true } : {}),
      ...callMeta(opts),
    }));
  }

  scope.agent = (prompt, opts) => invokeAgent(prompt, opts, false, false);
  scope.agent.withMeta = (prompt, opts) => invokeAgent(prompt, opts, true, false);
  scope.goal = (spec) => invokeAgent(undefined, spec, true, true);
  scope.action = (actionId, input, opts) => invokeAction(actionId, input, opts, false);
  scope.action.withMeta = (actionId, input, opts) => invokeAction(actionId, input, opts, true);
  scope.phase = (title) => {
    if (typeof title !== "string" || title.trim() === "") throw new Error("phase(title) requires a non-empty string.");
    scope.ambientPhaseIndex = definePhase(title);
    scope.ambientPhaseTitle = scopedTitle(title);
  };
  scope.log = log;
  scope.console = { log: writeConsole, info: writeConsole, warn: writeConsole, error: writeConsole, debug: writeConsole };
  scope.sleep = async (ms, opts) => {
    checkCallOptionsBoundary(opts, "sleep() opts", true);
    const st = activeState();
    await callHost("sleep", { scopePath: st.path, scopeCallIndex: st.nextJournalCallIndex++, ms, opts, ...callMeta(opts) });
    return undefined;
  };
  scope.workflow = async (nameOrRef, args, opts) => {
    if (scope.depth >= MAX_NESTING) {
      throw new Error("workflow() cannot be nested more than " + MAX_NESTING + " levels deep — you are already inside the workflow '" + scope.name + "'. Call the agents inline instead.");
    }
    const { ref, label } = parseWorkflowRef(nameOrRef);
    if (args !== undefined) checkBoundary(args, 'workflow("' + label + '") args', true);
    checkCallOptionsBoundary(opts, 'workflow("' + label + '") opts', true);
    if (nestedCount >= workerData.nestedCap) {
      const err = new Error("Workflow exceeded its cap of " + workerData.nestedCap + " nested workflow() calls.");
      err.workflowFatal = true;
      throw err;
    }
    nestedCount++;
    const parentState = activeState();
    const childPath = parentState.path + "/" + parentState.nextChildIndex++;
    let loaded;
    try {
      loaded = await callHost("workflow", {
        scopePath: childPath, scopeCallIndex: 0, ref,
        ...(args !== undefined ? { args } : {}), ...(opts !== undefined ? { opts } : {}),
        ...callMeta(opts),
      });
    } catch (error) {
      if (isFatal(error)) throw error;
      throw new Error('workflow("' + label + '"): ' + describe(error));
    }
    if (loaded && loaded.kind === "node") return toRealmValue(loaded.result);
    const child = makeScope(loaded.name, scope.depth + 1, childPath);
    child.ambientPhaseIndex = nextPhase();
    child.ambientPhaseTitle = child.prefix;
    emit({ type: "workflow_phase", index: child.ambientPhaseIndex, title: child.prefix });

    let fn;
    try {
      fn = new vm.Script("(async (agent, phase, log, workflow, action, console, args, goal, sleep) => {\\n" + loaded.body + "\\n})", {
        filename: "workflow:" + loaded.name + ".js", lineOffset: -1,
      }).runInContext(realmContext);
    } catch (error) {
      throw new Error('workflow("' + label + '"): ' + describe(error));
    }
    const effectiveArgs = loaded.hasArgs ? toRealmValue(loaded.args) : toRealmValue(args);
    const value = await journalCtx.run({ rootPath: child.rootPath, state: child }, () =>
      fn(child.agent, child.phase, child.log, child.workflow, child.action, child.console, effectiveArgs, child.goal, child.sleep)
    );
    checkBoundary(value, 'the result of workflow("' + label + '")', true);
    return value;
  };
  return scope;
}

function branchRunner() {
  const active = journalCtx.getStore();
  if (!active) throw new Error("Workflow journal context is unavailable.");
  const basePath = active.state.path + "/" + active.state.nextChildIndex++;
  return (index, fn) => journalCtx.run({ rootPath: active.rootPath, state: { path: basePath + "/" + index, nextJournalCallIndex: 0, nextChildIndex: 0 } }, fn);
}

async function parallel(thunks) {
  const list = toList(thunks, "parallel(thunks)");
  for (let i = 0; i < list.length; i++) {
    if (typeof list[i] !== "function") throw new Error("parallel(thunks) expects an array of functions; item " + i + " is not one.");
  }
  const inBranch = branchRunner();
  return toRealmArray(await Promise.all(list.map((thunk, i) => inBranch(i, async () => {
    try { return await thunk(); } catch (err) { if (isFatal(err)) throw err; return null; }
  }))));
}

async function pipeline(items, ...stages) {
  const list = toList(items, "pipeline(items, ...stages)");
  for (let i = 0; i < stages.length; i++) {
    if (typeof stages[i] !== "function") throw new Error("pipeline(items, ...stages) expects stages to be functions; stage " + i + " is not one.");
  }
  const inBranch = branchRunner();
  return toRealmArray(await Promise.all(list.map((item, i) => inBranch(i, async () => {
    let val = item;
    for (let s = 0; s < stages.length; s++) {
      try { val = await stages[s](val, item, i); } catch (err) { if (isFatal(err)) throw err; return null; }
    }
    return val;
  }))));
}

async function main() {
  const root = makeScope(undefined, 0, "root");
  const sandbox = {
    agent: root.agent, goal: root.goal, parallel, pipeline,
    phase: root.phase, log: root.log, workflow: root.workflow,
    action: root.action, sleep: root.sleep, console: root.console,
  };
  realmContext = vm.createContext(sandbox, { name: "workflow", codeGeneration: { strings: false, wasm: false } });
  realmObjectPrototype = vm.runInContext("Object.prototype", realmContext);
  realmNewArray = vm.runInContext("(function () { return []; })", realmContext);
  realmPush = vm.runInContext("(function (a, v) { a.push(v); })", realmContext);
  realmParse = vm.runInContext("JSON.parse", realmContext);
  // Install determinism prelude once on the root realm (shared by root and all nested workflows).
  new vm.Script(PRELUDE, { filename: "workflow-prelude.js" }).runInContext(realmContext);
  sandbox.args = workerData.argsJson === undefined ? undefined : realmParse(workerData.argsJson);

  const script = new vm.Script("(async () => {\\n" + workerData.body + "\\n})()", { filename: "workflow.js", lineOffset: -1 });
  const value = await journalCtx.run({ rootPath: root.rootPath, state: root }, () => script.runInContext(realmContext));
  checkBoundary(value, "the workflow result", true);
  flushProgress();
  send({ type: "complete", value });
}

function reportError(err) {
  if (budgetError !== undefined) return;
  try { flushProgress(); } catch (error) { if (isFatal(error)) return; }
  const message = (err && err.message ? String(err.message) : String(err)).slice(0, 2048);
  port.postMessage(JSON.stringify({ type: "error", message }));
}
main().catch(reportError);
`
}

export const WORKER_SOURCE = buildWorkerSource()
