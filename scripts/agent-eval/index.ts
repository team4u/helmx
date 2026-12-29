import { scenarios } from './cases.ts'
import { evalCli } from './cli.ts'
import { prompt, promptHash, run } from './model.ts'
import { context, format, score, traceSchema } from './score.ts'

await evalCli({
  usage: 'index.ts [--case 01a]', scenarios, prompt, promptHash, traceSchema, run, score,
  matches: (id, query) => /^\d\d$/.test(query) && id.startsWith(query) && !id.includes('-'),
  show(s) {
    for (const step of s.steps) {
      console.log(`  ${step.index + 1}. ${step.title} ${step.why}`)
      console.log(format({ context: context(step), incomingMessageId: step.incoming, notificationMessageId: step.notification, required: step.calls, reply: step.reply, forbid: step.forbid, forbidOtherCalls: true }))
    }
  },
})
