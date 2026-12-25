import { usePluginClientHost, type GroupActivityProps, type GroupComposerPurpose } from './host-port.js'
import { useRequiredPluginContextBase } from './plugin-context.js'
import { useScreenParams } from './screen-params.js'

/** Embed the host's first-message editor in a conversation group screen. */
export function GroupComposer({ groupId, purpose }: { groupId: string; purpose?: GroupComposerPurpose }) {
  const { pluginId } = useRequiredPluginContextBase()
  const screen = useScreenParams()
  const Editor = usePluginClientHost().groupComposer
  return <Editor purpose={purpose} draftScope={{ pluginId, id: groupId }} isSplit={screen?.isSplit === true} />
}

/** Counts for the group's foreground and background conversations, independent of any preview limit. */
export function GroupActivity(props: GroupActivityProps) {
  const { pluginId } = useRequiredPluginContextBase()
  const Activity = usePluginClientHost().groupActivity
  return <Activity {...props} pluginId={pluginId} />
}
