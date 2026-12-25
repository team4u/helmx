import { useLayoutEffect } from 'react'
import { CONVERSATION_HEADER_SLOT, type ConversationHeaderSlotProps } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isPluginSummaryActive } from '../lib/live-state.js'
import { useGroupedUi, useHelmxSelector, useStoreActions } from '../lib/store-context.js'
import { matchesUiScope, SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { useScreenSidebarSlot } from '../shell/screen-sidebar-slot-context.js'
import { PluginClientLoader } from './PluginClientLoader.js'
import { collectSlotItems } from './plugin-slot-model.js'

type RowProps = Pick<ConversationHeaderSlotProps, 'conversation' | 'menuOpen' | 'registerMenuItems' | 'retainMenu'>

function MenuLoadError({ pluginId, message, registerMenuItems }: {
  pluginId: string; message: string; registerMenuItems: ConversationHeaderSlotProps['registerMenuItems']
}) {
  const { t } = useWebLocale()
  const { pushNotice } = useStoreActions()
  const label = t('ui.pluginUi.loadFailedTitle', { pluginId })
  useLayoutEffect(() => registerMenuItems([{
    id: 'load-error', icon: 'alert-triangle', label,
    onSelect: () => pushNotice({ type: 'notification', level: 'error', title: label, body: message }),
  }]), [registerMenuItems, label, message, pushNotice])
  return null
}

export function ConversationRowMenuPlugins(props: RowProps) {
  const { pluginSlots } = useGroupedUi()
  const plugins = useHelmxSelector(state => state.pluginById)
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const sidebar = useScreenSidebarSlot()
  const items = collectSlotItems(pluginSlots, CONVERSATION_HEADER_SLOT, scope => matchesUiScope(props.conversation, scope))
  // Portalled dialogs bubble through the row. A click in the picker must never open the conversation.
  return <div style={{ display: 'contents' }} onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
    {items.map(({ pluginId, spec }) => {
      const plugin = plugins.get(pluginId)
      if (!plugin || !isPluginSummaryActive(plugin)) return null
      return <PluginClientLoader<ConversationHeaderSlotProps> key={`${pluginId}/${spec.id}`} pluginId={pluginId}
        clientRef={spec.client} expectedHash={plugin.clientHashes?.[spec.client.module]} conversationId={props.conversation.id}
        loading={() => null}
        error={message => props.menuOpen && <MenuLoadError pluginId={pluginId} message={message} registerMenuItems={props.registerMenuItems} />}
        ready={Header => 'supportsMenuOnly' in Header && Header.supportsMenuOnly === true && (
          <Header {...props} menuOnly isSplit={false} mobile={mobile} onNavigate={mobile ? sidebar?.closeMobileSidebar : undefined} />
        )} />
    })}
  </div>
}
