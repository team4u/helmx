import { useCallback, useLayoutEffect, useState, type ReactNode } from 'react'
import { CONVERSATION_HEADER_SLOT, type ConversationHeaderSlotProps } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { isPluginSummaryActive } from '../lib/live-state.js'
import type { OverviewCard } from '../overview/overview-model.js'
import { useConversationPluginSummary, useGroupedUi, useHelmxSelector, useStoreActions } from '../lib/store-context.js'
import { matchesUiScope, SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { useScreenSidebarSlot } from '../shell/screen-sidebar-slot-context.js'
import { PluginClientLoader } from './PluginClientLoader.js'
import { RowMenuContext, type RegisterMenuItems } from './use-conversation-menu-items.js'
import { collectSlotItems } from './plugin-slot-model.js'

type RowProps = Pick<ConversationHeaderSlotProps, 'conversation' | 'isSplit' | 'menuOpen' | 'registerMenuItems' | 'retainMenu' | 'rowMenuSurface'>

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

interface Menu {
  id: number
  register: RegisterMenuItems
  open: boolean
  retained: number
  retain: () => () => void
}

// Status updates can move a row between sections while its picker or request is still active.
export function ConversationRowMenuHost({ cards, isSplit = false, sidebar = false, children }: {
  cards: readonly Pick<OverviewCard, 'root' | 'rootCursor'>[]; isSplit?: boolean; sidebar?: boolean; children: ReactNode
}) {
  const [menus, setMenus] = useState<Menu[]>([])
  const mount = useCallback((id: number, register: RegisterMenuItems) => {
    const update = (patch: (menu: Menu) => Menu) => setMenus(prev => prev.map(m => m.id === id ? patch(m) : m).filter(m => m.open || m.retained > 0))
    const retain = () => {
      update(m => ({ ...m, retained: m.retained + 1 }))
      return () => update(m => ({ ...m, retained: m.retained - 1 }))
    }
    setMenus(prev => prev.some(m => m.id === id)
      ? prev.map(m => m.id === id ? { ...m, register, open: true } : m)
      : [...prev, { id, register, open: true, retained: 0, retain }])
    return () => update(m => m.register === register ? { ...m, open: false } : m)
  }, [])
  return <RowMenuContext.Provider value={mount}>
    {children}
    {menus.map(menu => {
      const card = cards.find(card => card.root.id === menu.id)
      return card && <ConversationRowMenuPlugins key={menu.id} conversation={card.root} cursor={card.rootCursor} isSplit={isSplit}
        rowMenuSurface={sidebar ? 'sidebar' : 'overview'} menuOpen={menu.open} registerMenuItems={menu.register} retainMenu={menu.retain} />
    })}
  </RowMenuContext.Provider>
}

function ConversationRowMenuPlugins({ cursor, ...props }: RowProps & { cursor?: OverviewCard['rootCursor'] }) {
  const { pluginSlots } = useGroupedUi()
  const plugins = useHelmxSelector(state => state.pluginById)
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const sidebar = useScreenSidebarSlot()
  const items = collectSlotItems(pluginSlots, CONVERSATION_HEADER_SLOT, scope => matchesUiScope(props.conversation, scope))
  const conversation = useConversationPluginSummary(props.conversation, cursor, items.length > 0)
  return <>
    {items.map(({ pluginId, spec }) => {
      const plugin = plugins.get(pluginId)
      if (!plugin || !isPluginSummaryActive(plugin)) return null
      return <PluginClientLoader<ConversationHeaderSlotProps> key={`${pluginId}/${spec.id}`} pluginId={pluginId}
        clientRef={spec.client} expectedHash={plugin.clientHashes?.[spec.client.module]} conversationId={props.conversation.id}
        loading={() => null}
        error={message => props.menuOpen && <MenuLoadError pluginId={pluginId} message={message} registerMenuItems={props.registerMenuItems} />}
        ready={Header => 'supportsMenuOnly' in Header && Header.supportsMenuOnly === true && (
          <Header {...props} conversation={conversation} menuOnly mobile={mobile} onNavigate={mobile ? sidebar?.closeMobileSidebar : undefined} />
        )} />
    })}
  </>
}
