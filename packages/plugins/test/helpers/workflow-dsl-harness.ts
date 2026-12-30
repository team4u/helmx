import {
  actionJournalKey,
  runWorkflow,
  type JournalWriteInput,
  type ResumeAgentOptions,
  type RunWorkflowOptions,
  type WorkflowHost,
  type WorkflowJournalEntry,
  type WorkflowSpawnRequest,
} from '../../src/workflow/dsl/index.js'

import { pinAction } from '@helmx/protocol'

export function prepareTestAction(pluginId: string, idempotent = false): NonNullable<WorkflowHost['prepareAction']> {
  return (id, input) => {
    const manifest = { pluginId, id, idempotent, description: id, inputSchema: {}, outputSchema: {} }
    return { binding: { pin: pinAction(manifest), manifest, request: actionJournalKey(id, input), runId: 'wf_test' }, idempotent }
  }
}

export const META = (name: string) => `export const meta = { name: ${JSON.stringify(name)}, description: "test" }\n`

export function makeLedger() {
  const entries: WorkflowJournalEntry[] = []
  return {
    entries,
    append: (entry: JournalWriteInput) => { entries.push({ ...entry, v: 1, seq: entries.length }) },
  }
}

/** Recording never mutates the replay prefix. Read-only replay tests omit append altogether. */
export async function recordWorkflow(
  script: string,
  host: WorkflowHost,
  options: Pick<RunWorkflowOptions, 'signal' | 'redact'> & Pick<NonNullable<RunWorkflowOptions['journal']>, 'entries' | 'retryFailedCalls'> = {},
) {
  const { entries, retryFailedCalls, ...runtime } = options
  const ledger = makeLedger()
  const result = await runWorkflow({ script, host, ...runtime, journal: { entries, retryFailedCalls, append: ledger.append } })
  return { ...result, entries: ledger.entries }
}

export function makeFakeHost(options: {
  agentResult?: (prompt: string) => string | Promise<string>
  actionHandler?: (actionId: string, input: unknown) => unknown
  prepareAction?: WorkflowHost['prepareAction']
  runGate?: WorkflowHost['runGate']
} = {}) {
  const spawns: WorkflowSpawnRequest[] = []
  const actions: string[] = []
  const host: WorkflowHost = {
    async spawnAgent(request) {
      spawns.push(request)
      return { ok: true, text: options.agentResult ? await options.agentResult(request.prompt) : `ok:${request.prompt}` }
    },
    abortAgent() {},
    async invokeAction(actionId, input, context) {
      actions.push(actionId)
      const result = options.actionHandler ? await options.actionHandler(actionId, input) : { echoed: input }
      await context.onCommitted(await result)
    },
    prepareAction: options.prepareAction ?? prepareTestAction('p'),
    runGate: options.runGate,
    loadWorkflow: () => ({ ok: false, message: 'no nested workflows in fake host' }),
  }
  return { ...host, spawns, actions, get actionCalls() { return actions.length } }
}

/** One pass gets fresh host observations and a separate output ledger, even on replay. */
export async function runAudited(script: string, entries?: WorkflowJournalEntry[]) {
  const resumes: ResumeAgentOptions[] = []
  const gates: string[] = []
  const host = makeFakeHost({
    actionHandler: (_id, input) => ({ echoed: input, n: host.actionCalls }),
    async runGate(command) {
      gates.push(command)
      return { ok: command !== 'false', output: `gate:${command}` }
    },
  })
  host.resumeAgent = async (_id, prompt, opts = {}) => {
    resumes.push(opts)
    opts.onResolved?.({ conversationId: 1 })
    return { ok: true, text: `resumed:${prompt}` }
  }
  const result = await recordWorkflow(script, host, { entries })
  return { ...result, spawns: host.spawns, resumes, gates, actions: host.actions }
}
