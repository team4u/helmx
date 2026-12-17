import { usePluginClientHost, type ConversationActivityLineProps } from './host-port.js'

export function ConversationActivityLine(props: ConversationActivityLineProps) {
  const HostLine = usePluginClientHost().conversationActivityLine
  return <HostLine {...props} />
}
