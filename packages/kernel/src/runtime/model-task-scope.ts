import type { Models } from '@earendil-works/pi-ai'
import type { Harness, HarnessOptions } from '@earendil-works/pi-durable'
import { ModelContentProtectionError, type ModelTaskScope } from './model-content-protection.js'
import { getSdkTask } from './sdk-ids.js'

type Telemetry = NonNullable<HarnessOptions['telemetry']>
type ModelOptions = Parameters<Models['streamSimple']>[2]

export function createModelTaskScope(getHarness: () => Harness | undefined): {
  telemetry: Telemetry
  resolve(options: ModelOptions, observed?: ModelTaskScope): Promise<ModelTaskScope>
} {
  const scopes = new WeakMap<Telemetry, { taskId: number; attempt?: number }>()
  const telemetry: Telemetry = {
    async startSpan(options, run) {
      const span = { ...telemetry, addLink() {}, addEvent() {}, setAttributes() {}, setStatus() {} }
      const taskId = options.attributes?.['task.id']
      const attempt = options.attributes?.['attempt']
      // pi-durable passes its phase span into generation, compaction and resumed deferred polls.
      if (options.name === 'pi.durable.phase' && typeof taskId === 'number') {
        scopes.set(span, { taskId, ...(typeof attempt === 'number' ? { attempt } : {}) })
      }
      return run(span)
    },
  }
  return {
    telemetry,
    async resolve(options: ModelOptions, observed?: ModelTaskScope): Promise<ModelTaskScope> {
      const phase = options?.telemetry && scopes.get(options.telemetry)
      if (phase && observed?.taskId === phase.taskId && observed.conversationId !== undefined) {
        return { ...observed, ...phase }
      }
      if (!phase) {
        if (observed?.conversationId !== undefined) return observed
        throw new ModelContentProtectionError()
      }
      const harness = getHarness()
      if (harness) {
        const task = await getSdkTask(harness, phase.taskId)
        if (task) return { ...phase, conversationId: task.conversationId }
      }
      throw new ModelContentProtectionError()
    },
  }
}
