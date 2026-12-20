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

export interface WorkerDataInput {
  body: string
  argsJson?: string
  itemCap: number
  nestedCap: number
}

export interface WorkerRuntimeDeps {
  parentPort: MessagePort
  workerData: WorkerDataInput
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
  interface FatalError extends Error {
    workflowFatal?: boolean
  }

  interface HostResponseMessage {
    type: string
    callId: number
    ok: boolean
    value?: unknown
    error?: string
    fatal?: boolean
  }

  type ProgressEntry =
    | { type: 'workflow_phase'; index: number; title: string }
    | { type: 'workflow_log'; message: string }

  interface JournalState {
    path: string
    nextJournalCallIndex: number
    nextChildIndex: number
  }

  interface JournalStore {
    rootPath: string
    state: JournalState
  }

  interface LoadedWorkflowResponse {
    kind?: string
    result?: unknown
    name: string
    body: string
    hasArgs?: boolean
    args?: unknown
  }

  interface WorkflowScope extends JournalState {
    rootPath: string
    name: string | undefined
    depth: number
    prefix: string
    ambientPhaseIndex: number | undefined
    ambientPhaseTitle: string | undefined
    phaseIndexByTitle: Map<string, number>
    agent: ((prompt: unknown, opts?: unknown) => Promise<unknown>) & {
      withMeta: (prompt: unknown, opts?: unknown) => Promise<unknown>
    }
    goal: (spec: unknown) => Promise<unknown>
    action: ((actionId: unknown, input?: unknown, opts?: unknown) => Promise<unknown>) & {
      withMeta: (actionId: unknown, input?: unknown, opts?: unknown) => Promise<unknown>
    }
    phase: (title: unknown) => void
    log: (message: unknown) => void
    console: {
      log: (...items: unknown[]) => void
      info: (...items: unknown[]) => void
      warn: (...items: unknown[]) => void
      error: (...items: unknown[]) => void
      debug: (...items: unknown[]) => void
    }
    sleep: (ms: unknown, opts?: unknown) => Promise<undefined>
    workflow: (nameOrRef: unknown, args?: unknown, opts?: unknown) => Promise<unknown>
  }

  const { parentPort: port, workerData, vm, AsyncLocalStorage: AsyncLocalStorageCtor, checkJsonBudget, validateBoundaryValue: validateBoundary } = deps
  const ITEM_CAP = workerData.itemCap
  const forbiddenKeys = new Set(cfg.forbiddenKeys)
  const journalCtx = new AsyncLocalStorageCtor<JournalStore>()
  const REF_KEYS = ['name', 'script', 'scriptPath', 'skill'] as const

  let progressBytes = 0
  let progressEntries = 0
  let sentBytes = 0
  let budgetError: FatalError | undefined
  let nextCallId = 1
  let nextPhaseIndex = 0
  let nestedCount = 0
  const pendingCalls = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>()
  let progressQueue: ProgressEntry[] = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  let realmObjectPrototype: object | null = null
  let realmNewArray: (() => unknown[]) | null = null
  let realmPush: ((arr: unknown[], value: unknown) => void) | null = null
  let realmParse: ((text: string) => unknown) | null = null
  let realmContext: vmModule.Context | null = null

  function failBudget(reason: string): never {
    if (budgetError === undefined) {
      const err: FatalError = new Error(`[${cfg.budgetCode}] ${reason}`)
      err.workflowFatal = true
      budgetError = err
      progressQueue = []
      port.postMessage(JSON.stringify({ type: 'error', message: err.message }))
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

  function reportError(err: unknown): void {
    if (budgetError !== undefined) return
    try {
      flushProgress()
    } catch (error) {
      if (isFatal(error)) return
    }
    const raw = err && typeof err === 'object' && 'message' in err && err.message ? String(err.message) : String(err)
    port.postMessage(JSON.stringify({ type: 'error', message: raw.slice(0, 2048) }))
  }

  function flushProgress(): void {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (progressQueue.length === 0) return
    const entries = progressQueue
    progressQueue = []
    send({ type: 'progress', entries })
  }

  function emit(entry: ProgressEntry): void {
    if (budgetError !== undefined) throw budgetError
    const text = entry.type === 'workflow_phase' ? entry.title : entry.message
    if (text.length > cfg.progressLineBytes) {
      failBudget(`worker progress entry exceeds ${cfg.progressLineBytes} bytes`)
    }
    const bytes = Buffer.byteLength(text)
    progressBytes += bytes
    if (bytes > cfg.progressLineBytes || ++progressEntries > cfg.progressEntries || progressBytes > cfg.progressBytes) {
      failBudget(
        `worker progress budget exceeded (${cfg.progressLineBytes} bytes per entry, ${cfg.progressBytes} total bytes, ${cfg.progressEntries} entries)`,
      )
    }
    progressQueue.push(entry)
    if (flushTimer === null) {
      flushTimer = setTimeout(() => {
        try {
          flushProgress()
        } catch (error) {
          reportError(error)
        }
      }, 0)
    }
  }

  function isFatal(err: unknown): boolean {
    return Boolean(err && typeof err === 'object' && (err as FatalError).workflowFatal === true)
  }

  function isObj(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  function toRealmValue(value: unknown): unknown {
    return value === undefined || value === null || typeof value !== 'object' ? value : realmParse!(JSON.stringify(value))
  }

  function toRealmArray(items: unknown[]): unknown[] {
    const arr = realmNewArray!()
    for (let i = 0; i < items.length; i++) realmPush!(arr, items[i])
    return arr
  }

  function checkBoundary(
    value: unknown,
    path: string,
    allowRootUndefined: boolean,
    allowOptionalFields = false,
    allowTopLevelUndefinedFields = false,
  ): unknown {
    return validateBoundary(value, path, {
      allowRootUndefined,
      allowOptionalFields,
      allowTopLevelUndefinedFields,
      extraObjectPrototype: realmObjectPrototype,
      forbiddenKeys,
      createError: (message) => new Error(message),
      checkBudget: (root) => {
        checkJsonBudget(root, cfg.messageBytes, () => failBudget('boundary value exceeds message size or depth budget'))
      },
    })
  }

  function checkCallOptionsBoundary(rawOpts: unknown, optsPath: string): void {
    if (!isObj(rawOpts)) return
    checkBoundary(rawOpts, optsPath, false, false, true)
  }

  function callHost(method: string, payload: unknown): Promise<unknown> {
    flushProgress()
    if (pendingCalls.size >= cfg.pendingCalls) {
      failBudget(`too many outstanding worker calls (${cfg.pendingCalls})`)
    }
    const callId = nextCallId++
    checkBoundary(payload, `${method} call`, true, true)
    send({ type: 'call', callId, method, payload })
    return new Promise((resolve, reject) => {
      pendingCalls.set(callId, { resolve, reject })
    })
  }

  port.on('message', (msg: HostResponseMessage | null | undefined) => {
    if (!msg || msg.type !== 'response') return
    const waiter = pendingCalls.get(msg.callId)
    if (!waiter) return
    pendingCalls.delete(msg.callId)
    if (msg.ok) {
      waiter.resolve(msg.value)
      return
    }
    const err: FatalError = new Error(msg.error || 'The workflow host rejected the call.')
    if (msg.fatal) err.workflowFatal = true
    waiter.reject(err)
  })

  function describe(value: unknown): string {
    if (typeof value === 'string') return value
    if (
      value &&
      typeof value === 'object' &&
      typeof (value as { message?: unknown }).message === 'string' &&
      typeof (value as { stack?: unknown }).stack === 'string'
    ) {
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

  function assertPlainRefObject(target: object, path: string): void {
    const proto = Object.getPrototypeOf(target)
    if (proto !== null && proto !== realmObjectPrototype && proto !== Object.prototype) {
      throw new Error(`Cannot pass a non-plain object across the workflow VM boundary (at ${path}).`)
    }
    if (Object.getOwnPropertySymbols(target).length > 0) {
      throw new Error(`Cannot pass an object with symbol keys across the workflow VM boundary (at ${path}).`)
    }
  }

  function parseWorkflowRef(nameOrRef: unknown): { ref: Record<string, unknown>; label: string } {
    if (typeof nameOrRef === 'string') {
      if (nameOrRef.trim() === '') throw new Error('workflow(nameOrRef) expects a non-empty name.')
      return { ref: { name: nameOrRef }, label: nameOrRef }
    }
    if (!isObj(nameOrRef)) {
      throw new Error('workflow(nameOrRef) expects a saved workflow name or { name | script | scriptPath | skill }.')
    }
    assertPlainRefObject(nameOrRef, 'workflow() ref')
    for (const k of Object.keys(nameOrRef)) {
      if (!(REF_KEYS as readonly string[]).includes(k)) {
        throw new Error(`workflow({ ... }) contains unknown key '${k}' (allowed: name, script, scriptPath, skill).`)
      }
    }
    const present = REF_KEYS.filter((k) => nameOrRef[k] !== undefined)
    if (present.length === 0) {
      throw new Error('workflow({ ... }) expects exactly one of `name`, `script`, `scriptPath`, or `skill`.')
    }
    if (present.length > 1) {
      throw new Error('workflow({ ... }) accepts only one of `name`, `script`, `scriptPath`, or `skill` (mutually exclusive).')
    }
    const key = present[0]!
    if (key !== 'skill') {
      const val = nameOrRef[key]
      if (typeof val !== 'string' || val.trim() === '') {
        throw new Error(`workflow({ ${key} }) expects a non-empty string.`)
      }
      return { ref: { [key]: val }, label: key === 'script' ? 'inline' : val }
    }
    const sk = nameOrRef['skill']
    if (!isObj(sk)) throw new Error('workflow({ skill }) expects a { skillId, path } object.')
    assertPlainRefObject(sk, 'workflow() ref.skill')
    for (const k of Object.keys(sk)) {
      if (k !== 'skillId' && k !== 'path') {
        throw new Error(`workflow({ skill }) contains unknown key '${k}' (only skillId and path are allowed).`)
      }
    }
    if (typeof sk['skillId'] !== 'string' || sk['skillId'].trim() === '' || typeof sk['path'] !== 'string' || sk['path'].trim() === '') {
      throw new Error('workflow({ skill }) expects non-empty string `skillId` and `path`.')
    }
    return { ref: { skill: { skillId: sk['skillId'], path: sk['path'] } }, label: `${sk['skillId']}/${sk['path']}` }
  }

  function makeScope(name: string | undefined, depth: number, rootPath: string): WorkflowScope {
    const scope = {
      rootPath,
      path: rootPath,
      nextJournalCallIndex: 0,
      nextChildIndex: 0,
      name,
      depth,
      prefix: name === undefined ? '' : `\u25b8 ${name}`,
      ambientPhaseIndex: undefined as number | undefined,
      ambientPhaseTitle: undefined as string | undefined,
      phaseIndexByTitle: new Map<string, number>(),
    } as WorkflowScope

    const activeState = (): JournalState => {
      const active = journalCtx.getStore()
      return active && active.rootPath === scope.rootPath ? active.state : scope
    }
    const scopedTitle = (title: string | undefined): string | undefined =>
      scope.prefix === '' ? title : title === undefined ? scope.prefix : `${scope.prefix} \u203a ${title}`

    const definePhase = (title: string): number => {
      let idx = scope.phaseIndexByTitle.get(title)
      if (idx !== undefined) return idx
      if (title.length > cfg.progressLineBytes) failBudget('worker phase title exceeds its budget')
      idx = nextPhase()
      scope.phaseIndexByTitle.set(title, idx)
      emit({ type: 'workflow_phase', index: idx, title: scopedTitle(title) ?? '' })
      return idx
    }

    const callMeta = (opts: unknown) => {
      const explicit = isObj(opts) ? opts['phase'] : undefined
      const ph = typeof explicit === 'string' && explicit.trim() !== ''
        ? { phaseIndex: definePhase(explicit), phaseTitle: scopedTitle(explicit) }
        : { phaseIndex: scope.ambientPhaseIndex, phaseTitle: scope.ambientPhaseTitle }
      return { ambientPhaseIndex: ph.phaseIndex, ambientPhaseTitle: ph.phaseTitle, scopePrefix: scope.prefix }
    }

    const log = (message: unknown): void => {
      emit({ type: 'workflow_log', message: `${scope.prefix === '' ? '' : `${scope.prefix}: `}${describe(message)}` })
    }

    const writeConsole = (...items: unknown[]): void => {
      const parts: string[] = []
      let chars = 0
      for (let i = 0; i < items.length; i++) {
        const part = describe(items[i])
        chars += part.length + 1
        if (chars > cfg.progressLineBytes) failBudget('worker console entry exceeds its budget')
        parts.push(part)
      }
      log(parts.join(' '))
    }

    async function invokeAgent(prompt: unknown, opts: unknown, withMeta: boolean, goalMode: boolean): Promise<unknown> {
      if (isObj(opts)) {
        if (opts['schema'] !== undefined && typeof opts['schema'] === 'object' && opts['schema'] !== null) {
          checkBoundary(opts['schema'], 'agent() opts.schema', false)
        }
        checkCallOptionsBoundary(opts, goalMode ? 'goal() spec' : 'agent() opts')
      }
      const st = activeState()
      return toRealmValue(await callHost('agent', {
        workflowRootPath: scope.rootPath,
        scopePath: st.path,
        scopeCallIndex: st.nextJournalCallIndex++,
        prompt,
        opts,
        ...(withMeta ? { withMeta: true } : {}),
        ...(goalMode ? { goalMode: true } : {}),
        ...callMeta(opts),
      }))
    }

    async function invokeAction(actionId: unknown, input: unknown, opts: unknown, withMeta: boolean): Promise<unknown> {
      if (input !== undefined) checkBoundary(input, `action('${String(actionId)}') input`, false)
      checkCallOptionsBoundary(opts, withMeta ? 'action.withMeta() opts' : 'action() opts')
      const st = activeState()
      return toRealmValue(await callHost('action', {
        scopePath: st.path,
        scopeCallIndex: st.nextJournalCallIndex++,
        actionId,
        input,
        opts,
        ...(withMeta ? { withMeta: true } : {}),
        ...callMeta(opts),
      }))
    }

    const agentFn = ((prompt: unknown, opts?: unknown) => invokeAgent(prompt, opts, false, false)) as WorkflowScope['agent']
    agentFn.withMeta = (prompt: unknown, opts?: unknown) => invokeAgent(prompt, opts, true, false)
    scope.agent = agentFn
    scope.goal = (spec: unknown) => invokeAgent(undefined, spec, true, true)

    const actionFn = ((actionId: unknown, input?: unknown, opts?: unknown) => invokeAction(actionId, input, opts, false)) as WorkflowScope['action']
    actionFn.withMeta = (actionId: unknown, input?: unknown, opts?: unknown) => invokeAction(actionId, input, opts, true)
    scope.action = actionFn

    scope.phase = (title: unknown) => {
      if (typeof title !== 'string' || title.trim() === '') throw new Error('phase(title) requires a non-empty string.')
      scope.ambientPhaseIndex = definePhase(title)
      scope.ambientPhaseTitle = scopedTitle(title)
    }
    scope.log = log
    scope.console = { log: writeConsole, info: writeConsole, warn: writeConsole, error: writeConsole, debug: writeConsole }
    scope.sleep = async (ms: unknown, opts?: unknown) => {
      checkCallOptionsBoundary(opts, 'sleep() opts')
      const st = activeState()
      await callHost('sleep', { scopePath: st.path, scopeCallIndex: st.nextJournalCallIndex++, ms, opts, ...callMeta(opts) })
      return undefined
    }
    scope.workflow = async (nameOrRef: unknown, args?: unknown, opts?: unknown) => {
      if (scope.depth >= cfg.maxNesting) {
        throw new Error(
          `workflow() cannot be nested more than ${cfg.maxNesting} levels deep — you are already inside the workflow '${scope.name}'. Call the agents inline instead.`,
        )
      }
      const { ref, label } = parseWorkflowRef(nameOrRef)
      if (args !== undefined) checkBoundary(args, `workflow("${label}") args`, true)
      checkCallOptionsBoundary(opts, `workflow("${label}") opts`)
      if (nestedCount >= workerData.nestedCap) {
        const err: FatalError = new Error(`Workflow exceeded its cap of ${workerData.nestedCap} nested workflow() calls.`)
        err.workflowFatal = true
        throw err
      }
      nestedCount++
      const parentState = activeState()
      const childPath = `${parentState.path}/${parentState.nextChildIndex++}`
      let loaded: LoadedWorkflowResponse
      try {
        loaded = (await callHost('workflow', {
          scopePath: childPath,
          scopeCallIndex: 0,
          ref,
          ...(args !== undefined ? { args } : {}),
          ...(opts !== undefined ? { opts } : {}),
          ...callMeta(opts),
        })) as LoadedWorkflowResponse
      } catch (error) {
        if (isFatal(error)) throw error
        throw new Error(`workflow("${label}"): ${describe(error)}`)
      }
      if (loaded && loaded.kind === 'node') return toRealmValue(loaded.result)
      const child = makeScope(loaded.name, scope.depth + 1, childPath)
      child.ambientPhaseIndex = nextPhase()
      child.ambientPhaseTitle = child.prefix
      emit({ type: 'workflow_phase', index: child.ambientPhaseIndex, title: child.prefix })

      let fn: (
        agent: WorkflowScope['agent'],
        phase: WorkflowScope['phase'],
        log: WorkflowScope['log'],
        workflow: WorkflowScope['workflow'],
        action: WorkflowScope['action'],
        consoleObj: WorkflowScope['console'],
        args: unknown,
        goal: WorkflowScope['goal'],
        sleep: WorkflowScope['sleep'],
      ) => Promise<unknown>
      try {
        fn = new vm.Script(`(async (agent, phase, log, workflow, action, console, args, goal, sleep) => {\n${loaded.body}\n})`, {
          filename: `workflow:${loaded.name}.js`,
          lineOffset: -1,
        }).runInContext(realmContext!)
      } catch (error) {
        throw new Error(`workflow("${label}"): ${describe(error)}`)
      }
      const effectiveArgs = loaded.hasArgs ? toRealmValue(loaded.args) : toRealmValue(args)
      const value = await journalCtx.run({ rootPath: child.rootPath, state: child }, () =>
        fn(child.agent, child.phase, child.log, child.workflow, child.action, child.console, effectiveArgs, child.goal, child.sleep),
      )
      checkBoundary(value, `the result of workflow("${label}")`, true)
      return value
    }
    return scope
  }

  function branchRunner(): (index: number, fn: () => Promise<unknown>) => Promise<unknown> {
    const active = journalCtx.getStore()
    if (!active) throw new Error('Workflow journal context is unavailable.')
    const basePath = `${active.state.path}/${active.state.nextChildIndex++}`
    return (index, fn) =>
      journalCtx.run(
        { rootPath: active.rootPath, state: { path: `${basePath}/${index}`, nextJournalCallIndex: 0, nextChildIndex: 0 } },
        fn,
      )
  }

  async function parallel(thunks: unknown): Promise<unknown[]> {
    const list = toList(thunks, 'parallel(thunks)')
    for (let i = 0; i < list.length; i++) {
      if (typeof list[i] !== 'function') {
        throw new Error(`parallel(thunks) expects an array of functions; item ${i} is not one.`)
      }
    }
    const inBranch = branchRunner()
    return toRealmArray(
      await Promise.all(
        list.map((thunk, i) =>
          inBranch(i, async () => {
            try {
              return await (thunk as () => Promise<unknown>)()
            } catch (err) {
              if (isFatal(err)) throw err
              return null
            }
          }),
        ),
      ),
    )
  }

  async function pipeline(items: unknown, ...stages: unknown[]): Promise<unknown[]> {
    const list = toList(items, 'pipeline(items, ...stages)')
    for (let i = 0; i < stages.length; i++) {
      if (typeof stages[i] !== 'function') {
        throw new Error(`pipeline(items, ...stages) expects stages to be functions; stage ${i} is not one.`)
      }
    }
    const inBranch = branchRunner()
    return toRealmArray(
      await Promise.all(
        list.map((item, i) =>
          inBranch(i, async () => {
            let val: unknown = item
            for (let s = 0; s < stages.length; s++) {
              try {
                val = await (stages[s] as (current: unknown, initial: unknown, index: number) => Promise<unknown>)(val, item, i)
              } catch (err) {
                if (isFatal(err)) throw err
                return null
              }
            }
            return val
          }),
        ),
      ),
    )
  }

  async function main(): Promise<void> {
    const root = makeScope(undefined, 0, 'root')
    const sandbox: Record<string, unknown> = {
      agent: root.agent,
      goal: root.goal,
      parallel,
      pipeline,
      phase: root.phase,
      log: root.log,
      workflow: root.workflow,
      action: root.action,
      sleep: root.sleep,
      console: root.console,
    }
    realmContext = vm.createContext(sandbox, { name: 'workflow', codeGeneration: { strings: false, wasm: false } })
    realmObjectPrototype = vm.runInContext('Object.prototype', realmContext) as object
    realmNewArray = vm.runInContext('(function () { return []; })', realmContext) as () => unknown[]
    realmPush = vm.runInContext('(function (a, v) { a.push(v); })', realmContext) as (arr: unknown[], value: unknown) => void
    realmParse = vm.runInContext('JSON.parse', realmContext) as (text: string) => unknown
    // Install determinism prelude once on the root realm (shared by root and all nested workflows).
    new vm.Script(cfg.prelude, { filename: 'workflow-prelude.js' }).runInContext(realmContext)
    sandbox['args'] = workerData.argsJson === undefined ? undefined : realmParse(workerData.argsJson)

    const script = new vm.Script(`(async () => {\n${workerData.body}\n})()`, { filename: 'workflow.js', lineOffset: -1 })
    const value = await journalCtx.run({ rootPath: root.rootPath, state: root }, () => script.runInContext(realmContext!))
    checkBoundary(value, 'the workflow result', true)
    flushProgress()
    send({ type: 'complete', value })
  }

  void main().catch(reportError)
}
