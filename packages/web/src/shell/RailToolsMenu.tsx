import { useRef, useState, type ReactNode } from 'react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuTrigger,
  HelmxIcon, IconButton, Kbd, Tooltip,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { AppearanceMenuButton } from '../ui/AppearanceMenuButton.js'
import { formatModShortcut } from './shortcuts-model.js'

export interface RailToolsMenuProps {
  /** 菜单相对轨道底部触发器的展开方向：桌面轨道向右，移动端抽屉底部向上。 */
  side: 'right' | 'top'
  align: 'start' | 'end'
  /** 桌面端在「全部快捷键」行尾展示 Mod+/ 按键提示；触控抽屉省略。 */
  showShortcutHints: boolean
  onOpenShortcuts: () => void
  onOpenChangelog: () => void
}

type PendingTool = 'preferences' | 'shortcuts' | 'hub-changelog'

/**
 * Activity Rail 底部唯一工具入口：快捷键、偏好设置与版本更新收进一个菜单，
 * 偏好面板与移动端「设置」菜单共用 AppearanceMenuButton 的锚定弹层，不再并排三个重复按钮。
 */
export function RailToolsMenu({ side, align, showShortcutHints, onOpenShortcuts, onOpenChangelog }: RailToolsMenuProps): ReactNode {
  const { t } = useWebLocale()
  const [open, setOpen] = useState(false)
  const [preferencesOpen, setPreferencesOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const pendingTool = useRef<PendingTool | null>(null)
  const triggerLabel = t('shell.sidebar.moreTools')

  return (
    <>
      <DropdownMenu open={open} onOpenChange={(next) => { if (next) pendingTool.current = null; setOpen(next) }}>
        <Tooltip content={triggerLabel} side="right">
          <DropdownMenuTrigger asChild>
            <IconButton
              ref={triggerRef}
              variant="ghost"
              size="sm"
              className="rail-more-toggle"
              icon={<HelmxIcon name="more-horizontal" size={16} />}
              aria-label={triggerLabel}
              data-testid="rail-more-toggle"
            />
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuPortal>
          <DropdownMenuContent
            className="pane-more-popover rail-tools-menu"
            side={side}
            align={align}
            sideOffset={6}
            collisionPadding={8}
            data-swipe-ignore="true"
            onCloseAutoFocus={(event) => {
              const tool = pendingTool.current
              if (tool === null) return
              pendingTool.current = null
              event.preventDefault()
              // 选中的菜单项即将卸载：先把焦点交还给仍在挂载的触发器，随后的偏好弹层 / 对话框才能把它记为回焦锚点。
              triggerRef.current?.focus({ preventScroll: true })
              if (tool === 'preferences') setPreferencesOpen(true)
              else if (tool === 'shortcuts') onOpenShortcuts()
              else onOpenChangelog()
            }}
          >
            <DropdownMenuItem
              icon="keyboard"
              shortcut={showShortcutHints ? <Kbd size="sm" desktopOnly>{formatModShortcut('/')}</Kbd> : undefined}
              onSelect={() => { pendingTool.current = 'shortcuts' }}
            >
              {t('shell.sidebar.openShortcuts')}
            </DropdownMenuItem>
            <DropdownMenuItem icon="sliders" onSelect={() => { pendingTool.current = 'preferences' }}>
              {t('shell.mobileNav.preferences')}
            </DropdownMenuItem>
            <DropdownMenuItem icon="file-text" onSelect={() => { pendingTool.current = 'hub-changelog' }}>
              {t('shell.hubChangelog.entry')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </DropdownMenu>
      <AppearanceMenuButton
        open={preferencesOpen}
        onOpenChange={setPreferencesOpen}
        anchorRef={triggerRef}
        returnFocusRef={triggerRef}
        hideTrigger
        menuSide={side === 'top' ? 'top' : 'right'}
        menuAlign={align}
        sideOffset={6}
      />
    </>
  )
}
