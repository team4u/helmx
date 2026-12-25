import { usePluginClientHost } from './host-port.js'
import { useRequiredPluginContextBase } from './plugin-context.js'
import { useScreenParams } from './screen-params.js'

/** Embed the host's first-message editor in a conversation group screen. */
export function GroupComposer({ groupId }: { groupId: string }) {
  const { pluginId } = useRequiredPluginContextBase()
  const screen = useScreenParams()
  const Editor = usePluginClientHost().groupComposer
  return <Editor draftScope={{ pluginId, id: groupId }} isSplit={screen?.isSplit === true} />
}
