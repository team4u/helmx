import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { localModel, type Complete } from './model.ts'

export async function evalCli<S extends { id: string; name: string; steps: unknown[] }, T extends { caseId: string; model: string; promptHash: string }>({
  usage, scenarios, matches, show, prompt, promptHash, traceSchema, run, score,
}: {
  usage: string; scenarios: S[]; matches?: (id: string, query: string) => boolean; show: (scenario: S) => void
  prompt: object; promptHash: string; traceSchema: z.ZodType<T>
  run: (scenario: S, model: string, complete: Complete) => Promise<T>; score: (scenario: S, trace: T) => string[]
}) {
  const { values } = parseArgs({ options: {
    list: { type: 'boolean' }, prompt: { type: 'boolean' }, show: { type: 'boolean' }, case: { type: 'string' },
    import: { type: 'string' }, model: { type: 'string' }, port: { type: 'string' }, out: { type: 'string' },
  } })
  const selected = scenarios.filter(s => !values.case || s.id === values.case || matches?.(s.id, values.case))
  if (Object.values(values).some(v => typeof v === 'string' && !v.trim()) || !selected.length ||
    [values.list, values.show, values.prompt, values.import, values.model].filter(Boolean).length !== 1 ||
    (values.model ? !values.port || !values.out : values.port || values.out)) {
    throw Error(`Usage: node scripts/agent-eval/${usage} (--list | --show | --prompt | --import file.json | --model name --port N --out file.json)`)
  }
  if (values.prompt) {
    console.log(JSON.stringify({ promptHash, ...prompt }, null, 2))
  } else if (values.list || values.show) {
    for (const s of selected) {
      console.log(`${s.id} ${s.name} (${s.steps.length})`)
      if (values.show) show(s)
    }
  } else {
    const traces = values.import ? z.array(traceSchema).parse(JSON.parse(readFileSync(values.import, 'utf8'))) : []
    if (values.import) {
      const wanted = new Set(selected.map(s => s.id))
      for (const trace of traces) if (!wanted.delete(trace.caseId)) throw Error(`Unexpected or duplicate trace ${trace.caseId}`)
      if (wanted.size) throw Error(`Missing traces: ${[...wanted].join(', ')}`)
    } else {
      if (existsSync(values.out!)) throw Error('Choose a new trace file')
      const complete = localModel(Number(values.port))
      for (const scenario of selected) {
        console.error(`model endpoint: ${scenario.id} ${scenario.name}`)
        traces.push(await run(scenario, values.model!, complete))
      }
      writeFileSync(values.out!, JSON.stringify(traces, null, 2), { flag: 'wx', mode: 0o600 })
    }
    let passed = 0
    for (const trace of traces) {
      const scenario = selected.find(s => s.id === trace.caseId)!
      const errors = score(scenario, trace)
      console.log(`${errors.length ? 'FAIL' : 'PASS'} ${scenario.id} ${scenario.name} (${trace.model}, ${trace.promptHash}${trace.promptHash === promptHash ? '' : ', different prompt'})`)
      if (!errors.length) passed++
      for (const error of errors) console.log(`  ${error}`)
    }
    const rate = (100 * passed / traces.length).toFixed(2)
    console.log(`${values.import ? 'import (unverified origin)' : 'local endpoint (fixture tools)'} ${passed}/${traces.length} paths (${rate}%)`)
    if (passed < traces.length) process.exitCode = 1
  }
}
