import type { ConversationLive, ScreenActivityPreviewProps, ScreenSpec } from '@helmx/protocol/browser'
import type { RightStageFrame } from '../lib/right-stage-model.js'
import type { QualifiedUiSpec } from '../lib/types.js'

type Screens = ReadonlyArray<QualifiedUiSpec<ScreenSpec>>

export function resolveMiniTaskPreview(target: RightStageFrame, screens: Screens) {
  if (target.kind !== 'screen' && target.kind !== 'workbench') return undefined
  for (const { pluginId, spec } of screens) {
    const preview = spec.activityPreview
    if (!preview || !spec.client) continue
    const matches = target.kind === 'screen'
      ? target.pluginId === pluginId && target.screenId === spec.id &&
        target.params !== undefined && Object.hasOwn(target.params, preview.screenParam) && Boolean(target.params[preview.screenParam]?.trim())
      : preview.workbenchPanel !== undefined && target.tab === `plugin:${pluginId}/${preview.workbenchPanel}`
    if (!matches) continue
    const props: ScreenActivityPreviewProps = { surface: target.kind, params: target.params }
    return { pluginId, clientRef: { module: spec.client.module, export: preview.export }, props }
  }
  return undefined
}

export function supportsMiniTask(target: RightStageFrame, screens: Screens): boolean {
  return target.kind === 'conversation' || resolveMiniTaskPreview(target, screens) !== undefined
}

export function miniTaskToolProgress(live: ConversationLive | undefined) {
  if (!live?.tools.length) return undefined
  const finished = live.tools.filter((tool) => tool.status === 'done' || tool.status === 'error').length
  return { finished, observed: live.tools.length }
}
