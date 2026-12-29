import { evalCli } from './cli.ts'
import { memoryCases } from './memory-cases.ts'
import { memoryPrompt, memoryPromptHash, memoryTrace, runMemory, scoreMemory } from './memory-eval.ts'
import { format } from './score.ts'

await evalCli({
  usage: 'memory.ts [--case personal]', scenarios: memoryCases, show: s => console.log(format(s)),
  prompt: memoryPrompt, promptHash: memoryPromptHash, traceSchema: memoryTrace, run: runMemory, score: scoreMemory,
})
