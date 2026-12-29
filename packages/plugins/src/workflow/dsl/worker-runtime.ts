/**
 * dsl/worker-runtime.ts — Type-checked deterministic VM worker entrypoint.
 *
 * Serialized into `Worker(..., { eval: true })` by `worker-source.ts` via `.toString()`.
 * Keep `runWorkflowWorker` strictly free of runtime imports and module-level closure captures;
 * all runtime dependencies and shared validators are injected via `(deps, cfg)`.
 */
import type { AsyncLocalStorage } from 'node:async_hooks'
import type vmModule from 'node:vm'
import type { MessagePort } from 'node:worker_threads'
import type { validateBoundaryValue } from './boundary-core.js'

export interface WorkerRuntimeDeps {
  parentPort: MessagePort
  workerData: { body: string; argsJson?: string; itemCap: number; nestedCap: number; depth: number }
  vm: typeof vmModule
  AsyncLocalStorage: typeof AsyncLocalStorage
  checkJsonBudget: (value: unknown, limit: number, fail: () => never) => void
  validateBoundaryValue: typeof validateBoundaryValue
}

export interface WorkerRuntimeConfig {
  prelude: string
  maxNesting: number
  messageBytes: number
  transferBytes: number
  pendingCalls: number
  progressBytes: number
  progressEntries: number
  progressLineBytes: number
  maxPhases: number
  budgetCode: string
  forbiddenKeys: readonly string[]
}

export function runWorkflowWorker(deps: WorkerRuntimeDeps, cfg: WorkerRuntimeConfig): void {
  type FatalError = Error & { workflowFatal?: boolean }
  type ProgressEntry = { type: 'workflow_phase'; index: number; title: string } | { type: 'workflow_log'; message: string }
  type JournalState = { path: string; nextJournalCallIndex: number; nextChildIndex: number }

  const { parentPort: port, workerData, vm, AsyncLocalStorage: AsyncLocalStorageCtor, checkJsonBudget, validateBoundaryValue: validateBoundary } = deps
  const ITEM_CAP = workerData.itemCap
  const forbiddenKeys = new Set(cfg.forbiddenKeys)
  const journalCtx = new AsyncLocalStorageCtor<{ rootPath: string; state: JournalState }>()
  const REF_KEYS = ['name', 'script', 'scriptPath', 'skill'] as const

  let progressBytes = 0, progressEntries = 0, sentBytes = 0, nextCallId = 1, nextPhaseIndex = 0, nestedCount = 0
  let budgetError: FatalError | undefined
  let progressQueue: ProgressEntry[] = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  const pendingCalls = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>()
  let realm!: { ctx: vmModule.Context; objectProto: object; parse: (text: string) => unknown; toArray: (items: unknown[]) => unknown[] }

  const makeFatal = (message: string): FatalError => Object.assign(new Error(message), { workflowFatal: true })
  const isFatal = (err: unknown) => Boolean(err && typeof err === 'object' && (err as FatalError).workflowFatal === true)
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
  const isNonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
  const toRealmValue = (v: unknown) => (v === undefined || v === null || typeof v !== 'object' ? v : realm.parse(JSON.stringify(v)))

  function failBudget(reason: string): never {
    if (budgetError === undefined) {
      budgetError = makeFatal(`[${cfg.budgetCode}] ${reason}`)
      progressQueue = []
      port.postMessage(JSON.stringify({ type: 'error', message: budgetError.message }))
    }
    throw budgetError
  }

  function encode(value: unknown, limit: number, label: string): string | undefined {
    const fail = (): never => failBudget(`${label} exceeds ${limit} bytes or maximum JSON depth`)
    checkJsonBudget(value, limit, fail)
    const json = JSON.stringify(value)
    if (json !== undefined && Buffer.byteLength(json) > limit) fail()
    return json
  }

  function send(message: unknown): void {
    if (budgetError !== undefined) throw budgetError
    const encoded = encode(message, cfg.messageBytes, 'worker message')
    if (encoded === undefined) return
    sentBytes += Buffer.byteLength(encoded)
    if (sentBytes > cfg.transferBytes) failBudget('worker outbound message budget exhausted')
    port.postMessage(encoded)
  }

  function nextPhase(): number {
    if (nextPhaseIndex >= cfg.maxPhases) failBudget('worker phase limit exceeded')
    return nextPhaseIndex++
  }

  function flushProgress(): void {
    if (flushTimer !== null) { clearTimeout(flushTimer); flushTimer = null }
    if (progressQueue.length === 0) return
    const entries = progressQueue
    progressQueue = []
    send({ type: 'progress', entries })
  }

  function reportError(err: unknown): void {
    if (budgetError !== undefined) return
    try { flushProgress() } catch (e) { if (isFatal(e)) return }
    const raw = err && typeof err === 'object' && 'message' in err && err.message ? String(err.message) : String(err)
    port.postMessage(JSON.stringify({ type: 'error', message: raw.slice(0, 2048) }))
  }

  function emit(entry: ProgressEntry): void {
    if (budgetError !== undefined) throw budgetError
    const text = entry.type === 'workflow_phase' ? entry.title : entry.message
    if (text.length > cfg.progressLineBytes) failBudget(`worker progress entry exceeds ${cfg.progressLineBytes} bytes`)
    const bytes = Buffer.byteLength(text)
    progressBytes += bytes
    if (bytes > cfg.progressLineBytes || ++progressEntries > cfg.progressEntries || progressBytes > cfg.progressBytes) {
      failBudget(`worker progress budget exceeded (${cfg.progressLineBytes} bytes per entry, ${cfg.progressBytes} total bytes, ${cfg.progressEntries} entries)`)
    }
    progressQueue.push(entry)
    flushTimer ??= setTimeout(() => { try { flushProgress() } catch (e) { reportError(e) } }, 0)
  }

  const checkBoundary = (value: unknown, path: string, allowRootUndefined: boolean, allowOptionalFields = false, allowTopLevelUndefinedFields = false) =>
    validateBoundary(value, path, {
      allowRootUndefined, allowOptionalFields, allowTopLevelUndefinedFields,
      extraObjectPrototype: realm.objectProto, forbiddenKeys,
      createError: (message) => new Error(message),
      checkBudget: (root) => checkJsonBudget(root, cfg.messageBytes, () => failBudget('boundary value exceeds message size or depth budget')),
    })

  const checkOpts = (rawOpts: unknown, optsPath: string) => {
    if (isObj(rawOpts)) checkBoundary(rawOpts, optsPath, false, false, true)
  }

  function callHost(method: string, payload: unknown): Promise<unknown> {
    flushProgress()
    if (pendingCalls.size >= cfg.pendingCalls) failBudget(`too many outstanding worker calls (${cfg.pendingCalls})`)
    const callId = nextCallId++
    checkBoundary(payload, `${method} call`, true, true)
    send({ type: 'call', callId, method, payload })
    return new Promise((resolve, reject) => { pendingCalls.set(callId, { resolve, reject }) })
  }

  port.on('message', (msg: { type: string; callId: number; ok: boolean; value?: unknown; error?: string; fatal?: boolean } | null | undefined) => {
    if (!msg || msg.type !== 'response') return
    const waiter = pendingCalls.get(msg.callId)
    if (!waiter) return
    pendingCalls.delete(msg.callId)
    if (msg.ok) waiter.resolve(msg.value)
    else {
      const text = msg.error || 'The workflow host rejected the call.'
      waiter.reject(msg.fatal ? makeFatal(text) : new Error(text))
    }
  })

  function describe(value: unknown): string {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object' && typeof (value as { message?: unknown }).message === 'string' && typeof (value as { stack?: unknown }).stack === 'string') {
      return (value as { message: string }).message
    }
    try {
      const json = encode(value, cfg.progressLineBytes, 'log value')
      if (json !== undefined) return json
    } catch (error) {
      if (isFatal(error)) throw error
    }
    return String(value)
  }

  function toList(value: unknown, what: string): unknown[] {
    if (!Array.isArray(value)) throw new Error(`${what} expects an array.`)
    const len = value.length >>> 0
    if (len > ITEM_CAP) throw new Error(`${what} was given ${len} items, over the limit of ${ITEM_CAP}.`)
    const out: unknown[] = []
    for (let i = 0; i < len; i++) out.push(value[i])
    return out
  }

  function checkPlainRef(target: object, path: string, allowed: readonly string[], unknownMsg: (k: string) => string): void {
    const proto = Object.getPrototypeOf(target)
    if (proto !== null && proto !== realm.objectProto && proto !== Object.prototype) {
      throw new Error(`Cannot pass a non-plain object across the workflow VM boundary (at ${path}).`)
    }
    if (Object.getOwnPropertySymbols(target).length > 0) {
      throw new Error(`Cannot pass an object with symbol keys across the workflow VM boundary (at ${path}).`)
    }
    for (const k of Object.keys(target)) if (!allowed.includes(k)) throw new Error(unknownMsg(k))
  }

  function parseWorkflowRef(nameOrRef: unknown): { ref: Record<string, unknown>; label: string } {
    if (typeof nameOrRef === 'string') {
      if (!isNonEmpty(nameOrRef)) throw new Error('workflow(nameOrRef) expects a non-empty name.')
      return { ref: { name: nameOrRef }, label: nameOrRef }
    }
    if (!isObj(nameOrRef)) {
      throw new Error('workflow(nameOrRef) expects a saved workflow name or { name | script | scriptPath | skill }.')
    }
    checkPlainRef(nameOrRef, 'workflow() ref', REF_KEYS, (k) => `workflow({ ... }) contains unknown key '${k}' (allowed: name, script, scriptPath, skill).`)
    const present = REF_KEYS.filter((k) => nameOrRef[k] !== undefined)
    if (present.length !== 1) {
      throw new Error(present.length === 0
        ? 'workflow({ ... }) expects exactly one of `name`, `script`, `scriptPath`, or `skill`.'
        : 'workflow({ ... }) accepts only one of `name`, `script`, `scriptPath`, or `skill` (mutually exclusive).')
    }
    const key = present[0]!
    if (key !== 'skill') {
      const val = nameOrRef[key]
      if (!isNonEmpty(val)) throw new Error(`workflow({ ${key} }) expects a non-empty string.`)
      return { ref: { [key]: val }, label: key === 'script' ? 'inline' : val }
    }
    const sk = nameOrRef['skill']
    if (!isObj(sk)) throw new Error('workflow({ skill }) expects a { skillId, path } object.')
    checkPlainRef(sk, 'workflow() ref.skill', ['skillId', 'path'], (k) => `workflow({ skill }) contains unknown key '${k}' (only skillId and path are allowed).`)
    if (!isNonEmpty(sk['skillId']) || !isNonEmpty(sk['path'])) {
      throw new Error('workflow({ skill }) expects non-empty string `skillId` and `path`.')
    }
    return { ref: { skill: { skillId: sk['skillId'], path: sk['path'] } }, label: `${sk['skillId']}/${sk['path']}` }
  }

  function makeScope(name: string | undefined, depth: number, rootPath: string) {
    const state: JournalState = { path: rootPath, nextJournalCallIndex: 0, nextChildIndex: 0 }
    const prefix = name === undefined ? '' : `\u25b8 ${name}`
    const phaseIndexByTitle = new Map<string, number>()
    let ambientPhaseIndex: number | undefined
    let ambientPhaseTitle: string | undefined
    if (name !== undefined) {
      ambientPhaseIndex = nextPhase()
      ambientPhaseTitle = prefix
      emit({ type: 'workflow_phase', index: ambientPhaseIndex, title: prefix })
    }

    const activeState = () => {
      const active = journalCtx.getStore()
      return active && active.rootPath === rootPath ? active.state : state
    }
    const scopedTitle = (title: string | undefined) =>
      prefix === '' ? title : title === undefined ? prefix : `${prefix} \u203a ${title}`

    const definePhase = (title: string): number => {
      let idx = phaseIndexByTitle.get(title)
      if (idx !== undefined) return idx
      if (title.length > cfg.progressLineBytes) failBudget('worker phase title exceeds its budget')
      idx = nextPhase()
      phaseIndexByTitle.set(title, idx)
      emit({ type: 'workflow_phase', index: idx, title: scopedTitle(title) ?? '' })
      return idx
    }

    const callMeta = (opts: unknown) => {
      const explicit = isObj(opts) ? opts['phase'] : undefined
      return isNonEmpty(explicit)
        ? { ambientPhaseIndex: definePhase(explicit), ambientPhaseTitle: scopedTitle(explicit), scopePrefix: prefix }
        : { ambientPhaseIndex, ambientPhaseTitle, scopePrefix: prefix }
    }

    const log = (message: unknown) => {
      emit({ type: 'workflow_log', message: `${prefix === '' ? '' : `${prefix}: `}${describe(message)}` })
    }

    const writeConsole = (...items: unknown[]) => {
      const parts: string[] = []
      for (let i = 0, chars = 0; i < items.length; i++) {
        const part = describe(items[i])
        if ((chars += part.length + 1) > cfg.progressLineBytes) failBudget('worker console entry exceeds its budget')
        parts.push(part)
      }
      log(parts.join(' '))
    }

    const callScoped = (method: string, opts: unknown, extra: Record<string, unknown>) => {
      const st = activeState()
      return callHost(method, { scopePath: st.path, scopeCallIndex: st.nextJournalCallIndex++, opts, ...extra, ...callMeta(opts) })
    }

    const invokeAgent = async (prompt: unknown, opts: unknown, withMeta: boolean, goalMode: boolean) => {
      if (isObj(opts)) {
        if (typeof opts['schema'] === 'object' && opts['schema'] !== null) checkBoundary(opts['schema'], 'agent() opts.schema', false)
        checkOpts(opts, goalMode ? 'goal() spec' : 'agent() opts')
      }
      return toRealmValue(await callScoped('agent', opts, {
        workflowRootPath: rootPath, prompt, ...(withMeta ? { withMeta: true } : {}), ...(goalMode ? { goalMode: true } : {}),
      }))
    }

    const invokeAction = async (actionId: unknown, input: unknown, opts: unknown, withMeta: boolean) => {
      if (input !== undefined) checkBoundary(input, `action('${String(actionId)}') input`, false)
      checkOpts(opts, withMeta ? 'action.withMeta() opts' : 'action() opts')
      return toRealmValue(await callScoped('action', opts, { actionId, input, depth, ...(withMeta ? { withMeta: true } : {}) }))
    }

    const agent = Object.assign((prompt: unknown, opts?: unknown) => invokeAgent(prompt, opts, false, false), {
      withMeta: (prompt: unknown, opts?: unknown) => invokeAgent(prompt, opts, true, false),
    })
    const action = Object.assign((id: unknown, input?: unknown, opts?: unknown) => invokeAction(id, input, opts, false), {
      withMeta: (id: unknown, input?: unknown, opts?: unknown) => invokeAction(id, input, opts, true),
    })
    const goal = (spec: unknown) => invokeAgent(undefined, spec, true, true)
    const phase = (title: unknown) => {
      if (!isNonEmpty(title)) throw new Error('phase(title) requires a non-empty string.')
      ambientPhaseIndex = definePhase(title)
      ambientPhaseTitle = scopedTitle(title)
    }
    const consoleObj = { log: writeConsole, info: writeConsole, warn: writeConsole, error: writeConsole, debug: writeConsole }
    const sleep = async (ms: unknown, opts?: unknown) => {
      checkOpts(opts, 'sleep() opts')
      await callScoped('sleep', opts, { ms })
      return undefined
    }
    const workflow = async (nameOrRef: unknown, args?: unknown, opts?: unknown): Promise<unknown> => {
      if (depth >= cfg.maxNesting) {
        throw new Error(`workflow() cannot be nested more than ${cfg.maxNesting} levels deep — you are already inside the workflow '${name}'. Call the agents inline instead.`)
      }
      const { ref, label } = parseWorkflowRef(nameOrRef)
      if (args !== undefined) checkBoundary(args, `workflow("${label}") args`, true)
      checkOpts(opts, `workflow("${label}") opts`)
      if (nestedCount >= workerData.nestedCap) throw makeFatal(`Workflow exceeded its cap of ${workerData.nestedCap} nested workflow() calls.`)
      nestedCount++
      const parentState = activeState()
      const childPath = `${parentState.path}/${parentState.nextChildIndex++}`
      let loaded: { kind?: string; result?: unknown; name: string; body: string; hasArgs?: boolean; args?: unknown }
      try {
        loaded = (await callHost('workflow', {
          scopePath: childPath, scopeCallIndex: 0, ref,
          ...(args !== undefined ? { args } : {}), ...(opts !== undefined ? { opts } : {}), ...callMeta(opts),
        })) as typeof loaded
      } catch (error) {
        if (isFatal(error)) throw error
        throw new Error(`workflow("${label}"): ${describe(error)}`)
      }
      if (loaded?.kind === 'node') return toRealmValue(loaded.result)
      const child = makeScope(loaded.name, depth + 1, childPath)
      let fn: (...params: unknown[]) => Promise<unknown>
      try {
        fn = new vm.Script(`(async (agent, phase, log, workflow, action, console, args, goal, sleep) => {\n${loaded.body}\n})`, {
          filename: `workflow:${loaded.name}.js`, lineOffset: -1,
        }).runInContext(realm.ctx) as typeof fn
      } catch (error) {
        throw new Error(`workflow("${label}"): ${describe(error)}`)
      }
      const b = child.bindings
      const value = await journalCtx.run({ rootPath: childPath, state: child.state }, () =>
        fn(b.agent, b.phase, b.log, b.workflow, b.action, b.console, toRealmValue(loaded.hasArgs ? loaded.args : args), b.goal, b.sleep),
      )
      checkBoundary(value, `the result of workflow("${label}")`, true)
      return value
    }

    return { state, bindings: { agent, goal, phase, log, workflow, action, sleep, console: consoleObj } }
  }

  async function runBranches(
    input: unknown, label: string,
    pickFns: (list: unknown[]) => unknown[], badFn: (i: number) => string,
    runItem: (item: unknown, i: number) => Promise<unknown>,
  ) {
    const list = toList(input, label)
    const fns = pickFns(list)
    for (let i = 0; i < fns.length; i++) if (typeof fns[i] !== 'function') throw new Error(badFn(i))
    const active = journalCtx.getStore()
    if (!active) throw new Error('Workflow journal context is unavailable.')
    const basePath = `${active.state.path}/${active.state.nextChildIndex++}`
    return realm.toArray(await Promise.all(list.map((item, i) =>
      journalCtx.run(
        { rootPath: active.rootPath, state: { path: `${basePath}/${i}`, nextJournalCallIndex: 0, nextChildIndex: 0 } },
        async () => { try { return await runItem(item, i) } catch (err) { if (isFatal(err)) throw err; return null } },
      ),
    )))
  }

  const parallel = (thunks: unknown) =>
    runBranches(thunks, 'parallel(thunks)', (l) => l, (i) => `parallel(thunks) expects an array of functions; item ${i} is not one.`,
      (thunk) => (thunk as () => Promise<unknown>)())

  const pipeline = (items: unknown, ...stages: unknown[]) =>
    runBranches(items, 'pipeline(items, ...stages)', () => stages, (i) => `pipeline(items, ...stages) expects stages to be functions; stage ${i} is not one.`,
      async (item, i) => {
        let val = item
        for (const stage of stages) val = await (stage as (cur: unknown, init: unknown, idx: number) => Promise<unknown>)(val, item, i)
        return val
      })

  async function main(): Promise<void> {
    const root = makeScope(undefined, workerData.depth, 'root')
    const sandbox: Record<string, unknown> = { ...root.bindings, parallel, pipeline }
    const ctx = vm.createContext(sandbox, { name: 'workflow', codeGeneration: { strings: false, wasm: false } })
    const helpers = vm.runInContext(
      '(() => { "use strict"; const p = Array.prototype.push; return { objectProto: Object.prototype, parse: JSON.parse, toArray(src) { const a = []; for (let i = 0; i < src.length; i++) p.call(a, src[i]); return a } } })()',
      ctx,
    ) as { objectProto: object; parse: (text: string) => unknown; toArray: (items: unknown[]) => unknown[] }
    realm = { ctx, ...helpers }
    // Install determinism prelude once on the root realm (shared by root and all nested workflows).
    new vm.Script(cfg.prelude, { filename: 'workflow-prelude.js' }).runInContext(ctx)
    sandbox['args'] = workerData.argsJson === undefined ? undefined : realm.parse(workerData.argsJson)

    const script = new vm.Script(`(async () => {\n${workerData.body}\n})()`, { filename: 'workflow.js', lineOffset: -1 })
    const value = await journalCtx.run({ rootPath: 'root', state: root.state }, () => script.runInContext(ctx))
    checkBoundary(value, 'the workflow result', true)
    flushProgress()
    send({ type: 'complete', value })
  }

  void main().catch(reportError)
}
