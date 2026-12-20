/**
 * dsl/worker-source.ts — Deterministic VM worker source assembler (`eval: true`).
 *
 * Composes the type-checked `runWorkflowWorker` entrypoint with single-source
 * `validateBoundaryValue` (`boundary-core.ts`), `checkJsonBudget` (`budgets.ts`),
 * `FORBIDDEN_JSON_KEYS` (`@helmx/protocol`), and `DETERMINISM_PRELUDE` (`meta.ts`) —
 * zero hand-mirrored JS copies, zero `esbuild` runtime dependency, zero prebuild step.
 */
import { FORBIDDEN_JSON_KEYS } from '@helmx/protocol'
import {
  checkJsonBudget, MAX_PROGRESS_BYTES, MAX_PROGRESS_ENTRIES, MAX_PROGRESS_LINE_BYTES, MAX_WORKER_MESSAGE_BYTES,
  MAX_WORKER_PENDING_CALLS, MAX_WORKER_TRANSFER_BYTES, MAX_WORKFLOW_PHASES, WORKFLOW_BUDGET_EXCEEDED,
} from '../budgets.js'
import { validateBoundaryValue } from './boundary-core.js'
import { DETERMINISM_PRELUDE } from './meta.js'
import { runWorkflowWorker, type WorkerRuntimeConfig } from './worker-runtime.js'

/** Root workflow is depth 0; nested workflow() may nest up to 2 levels deep (0 -> 1 -> 2). */
export const MAX_WORKFLOW_NESTING_DEPTH = 2

export function buildWorkerSource(): string {
  const config: WorkerRuntimeConfig = {
    prelude: DETERMINISM_PRELUDE,
    maxNesting: MAX_WORKFLOW_NESTING_DEPTH,
    messageBytes: MAX_WORKER_MESSAGE_BYTES,
    transferBytes: MAX_WORKER_TRANSFER_BYTES,
    pendingCalls: MAX_WORKER_PENDING_CALLS,
    progressBytes: MAX_PROGRESS_BYTES,
    progressEntries: MAX_PROGRESS_ENTRIES,
    progressLineBytes: MAX_PROGRESS_LINE_BYTES,
    maxPhases: MAX_WORKFLOW_PHASES,
    budgetCode: WORKFLOW_BUDGET_EXCEEDED,
    forbiddenKeys: FORBIDDEN_JSON_KEYS,
  }
  return `"use strict";
// tsx compiles TS modules with esbuild keepNames: true, emitting __name() calls inside .toString() output.
const __name = (target, value) => Object.defineProperty(target, "name", { value, configurable: true });
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");
const { AsyncLocalStorage } = require("node:async_hooks");
const checkJsonBudget = ${checkJsonBudget.toString()};
const validateBoundaryValue = ${validateBoundaryValue.toString()};
(${runWorkflowWorker.toString()})({ parentPort, workerData, vm, AsyncLocalStorage, checkJsonBudget, validateBoundaryValue }, ${JSON.stringify(config)});
`
}

export const WORKER_SOURCE = buildWorkerSource()
