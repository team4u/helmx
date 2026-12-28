import type { OverviewCardProgressSlotProps } from '@helmx/protocol/browser'
import { usePluginLocale, usePluginSessionDocState } from '@helmx/plugin-client'
import { summarizeStepItems } from '../checklist.js'
import { stepsOverviewCount, stepsOverviewParallel } from './copy.ts'
import { parseStepsSessionView } from './models.ts'
import { STEPS_SESSION_DOC } from './types.ts'

export function StepsOverviewProgress({ conversation }: OverviewCardProgressSlotProps) {
  const locale = usePluginLocale()
  const state = usePluginSessionDocState(STEPS_SESSION_DOC, conversation.id)
  const view = parseStepsSessionView(state.data)
  if (state.status !== 'ready' || !view?.steps.length || view.dismissed || view.settledOutcome) return null

  const counts = summarizeStepItems(view.steps)
  const count = stepsOverviewCount(counts, view.steps.length, locale)
  const parallel = counts.inProgress > 1 ? stepsOverviewParallel(counts.inProgress - 1, locale) : undefined
  return <div className="steps-overview-progress">
    {counts.firstInProgress && <span className="steps-overview-current truncate" title={counts.firstInProgress}>{counts.firstInProgress}</span>}
    <span className="steps-overview-count truncate" title={count}>{count}</span>
    {parallel && <span className="steps-overview-parallel">{parallel}</span>}
  </div>
}
