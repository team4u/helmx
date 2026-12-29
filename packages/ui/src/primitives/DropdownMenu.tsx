import * as React from 'react'
import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu'
import { HelmxIcon } from '../icons.js'
import { usePopperProps } from './primitive-helpers.js'
import { useFloatingPortalContainer } from './floating-portal-container.js'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'

export interface DropdownMenuPortalProps extends DropdownMenuPrimitive.DropdownMenuPortalProps {
  inline?: boolean
}

export function DropdownMenuPortal({ children, container, inline = false }: DropdownMenuPortalProps) {
  const target = useFloatingPortalContainer(container)
  return inline || typeof window === 'undefined' ? <>{children}</> : <DropdownMenuPrimitive.Portal container={target}>{children}</DropdownMenuPrimitive.Portal>
}

const MenuToggleContext = React.createContext<(() => void) | null>(null)

export function DropdownMenuRoot({ modal = false, open, defaultOpen, onOpenChange, ...props }: DropdownMenuPrimitive.DropdownMenuProps) {
  const [localOpen, setLocalOpen] = React.useState(defaultOpen ?? false)
  const changeOpen = React.useCallback((next: boolean) => {
    if (open === undefined) setLocalOpen(next)
    onOpenChange?.(next)
  }, [open, onOpenChange])
  const isOpen = open ?? localOpen
  const toggle = React.useCallback(() => changeOpen(!isOpen), [changeOpen, isOpen])
  return (
    <MenuToggleContext.Provider value={toggle}>
      <DropdownMenuPrimitive.Root modal={modal} open={isOpen} onOpenChange={changeOpen} {...props} />
    </MenuToggleContext.Provider>
  )
}

export const DropdownMenuTrigger = React.forwardRef<HTMLButtonElement, DropdownMenuPrimitive.DropdownMenuTriggerProps>(
  ({ onPointerDown, onPointerCancel, onClick, disabled, ...props }, ref) => {
    const toggle = React.useContext(MenuToggleContext)
    const pendingTouch = React.useRef(false)
    return <DropdownMenuPrimitive.Trigger {...props} ref={ref} disabled={disabled}
      onPointerDown={event => {
        pendingTouch.current = false
        onPointerDown?.(event)
        if (event.defaultPrevented || disabled || event.pointerType !== 'touch' || event.button !== 0 || event.ctrlKey) return
        // Radix selects on release over an item. Wait for the tap to finish before keyboard dismissal can move the menu under it.
        event.preventDefault()
        pendingTouch.current = true
      }}
      onPointerCancel={event => {
        pendingTouch.current = false
        onPointerCancel?.(event)
      }}
      onClick={event => {
        const touch = pendingTouch.current
        pendingTouch.current = false
        onClick?.(event)
        if (touch && !disabled && !event.defaultPrevented) toggle?.()
      }}
    />
  },
)
DropdownMenuTrigger.displayName = 'DropdownMenuTrigger'
export const DropdownMenuGroup = DropdownMenuPrimitive.Group

export interface DropdownMenuContentProps extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content> {
  portalled?: boolean
  inline?: boolean
}

export const DropdownMenuContent = React.forwardRef<React.ComponentRef<typeof DropdownMenuPrimitive.Content>, DropdownMenuContentProps>(
  ({ sideOffset = 4, align = 'end', portalled = false, inline = false, ...props }, ref) => {
    const content = (
      <DropdownMenuPrimitive.Content ref={ref} sideOffset={sideOffset} align={align} {...usePopperProps('helmx-dropdown-content', props)} />
    )
    return portalled ? <DropdownMenuPortal inline={inline}>{content}</DropdownMenuPortal> : content
  },
)
DropdownMenuContent.displayName = 'DropdownMenuContent'

export interface DropdownMenuItemProps extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item> {
  icon?: string | React.ReactNode
  description?: React.ReactNode
  shortcut?: React.ReactNode
  trailing?: React.ReactNode
  checked?: boolean
  danger?: boolean
}

export const DropdownMenuItem = React.forwardRef<React.ComponentRef<typeof DropdownMenuPrimitive.Item>, DropdownMenuItemProps>(
  ({ className = '', icon, description, shortcut, trailing, checked, danger = false, children, ...props }, ref) => {
    const hasStructured = icon !== undefined || description !== undefined || shortcut !== undefined || trailing !== undefined || checked !== undefined
    const hasDesc = hasRenderable(description)
    const hasShortcut = hasRenderable(shortcut)
    const hasTrailing = hasRenderable(trailing)
    const renderedIcon = typeof icon === 'string' ? (icon !== '' ? <HelmxIcon name={icon} size={14} /> : null) : hasRenderable(icon) ? icon : null

    return (
      <DropdownMenuPrimitive.Item
        ref={ref}
        className={joinClass(
          'helmx-dropdown-item',
          'popover-item',
          danger ? 'helmx-dropdown-item-danger popover-item-danger' : undefined,
          hasDesc ? 'helmx-dropdown-item-has-desc' : undefined,
          className,
        )}
        data-checked={checked !== undefined ? (checked ? 'true' : 'false') : undefined}
        {...props}
      >
        {hasStructured ? (
          <>
            {renderedIcon !== null ? <span className="helmx-dropdown-item-icon" aria-hidden="true">{renderedIcon}</span> : null}
            <span className="helmx-dropdown-item-body">
              <span className="helmx-dropdown-item-label">{children}</span>
              {hasDesc ? <span className="helmx-dropdown-item-desc">{description}</span> : null}
            </span>
            {hasTrailing || hasShortcut || checked === true ? (
              <span className="helmx-dropdown-item-trailing">
                {hasTrailing ? trailing : null}
                {hasShortcut ? <span className="helmx-dropdown-item-shortcut">{shortcut}</span> : null}
                {checked === true ? <HelmxIcon name="check" size={13} className="helmx-dropdown-item-check" /> : null}
              </span>
            ) : null}
          </>
        ) : children}
      </DropdownMenuPrimitive.Item>
    )
  },
)
DropdownMenuItem.displayName = 'DropdownMenuItem'

export interface DropdownMenuSeparatorProps extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator> {}
export const DropdownMenuSeparator = React.forwardRef<React.ComponentRef<typeof DropdownMenuPrimitive.Separator>, DropdownMenuSeparatorProps>(
  ({ className = '', ...props }, ref) => (
    <DropdownMenuPrimitive.Separator ref={ref} className={joinClass('helmx-dropdown-separator', 'popover-separator', className)} {...props} />
  ),
)
DropdownMenuSeparator.displayName = 'DropdownMenuSeparator'

export interface DropdownMenuLabelProps extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> {}
export const DropdownMenuLabel = React.forwardRef<React.ComponentRef<typeof DropdownMenuPrimitive.Label>, DropdownMenuLabelProps>(
  ({ className = '', ...props }, ref) => (
    <DropdownMenuPrimitive.Label ref={ref} className={joinClass('helmx-dropdown-label', className)} {...props} />
  ),
)
DropdownMenuLabel.displayName = 'DropdownMenuLabel'

export interface DropdownMenuArrowProps extends React.ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Arrow> {}
export const DropdownMenuArrow = React.forwardRef<React.ComponentRef<typeof DropdownMenuPrimitive.Arrow>, DropdownMenuArrowProps>(
  ({ className = '', width = 10, height = 5, ...props }, ref) => (
    <DropdownMenuPrimitive.Arrow ref={ref} width={width} height={height} className={joinClass('helmx-dropdown-arrow', className)} {...props} />
  ),
)
DropdownMenuArrow.displayName = 'DropdownMenuArrow'

export function DropdownMenu(props: DropdownMenuPrimitive.DropdownMenuProps) {
  return <DropdownMenuRoot {...props} />
}

DropdownMenu.Root = DropdownMenuRoot
DropdownMenu.Trigger = DropdownMenuTrigger
DropdownMenu.Portal = DropdownMenuPortal
DropdownMenu.Content = DropdownMenuContent
DropdownMenu.Item = DropdownMenuItem
DropdownMenu.Separator = DropdownMenuSeparator
DropdownMenu.Label = DropdownMenuLabel
DropdownMenu.Group = DropdownMenuGroup
DropdownMenu.Arrow = DropdownMenuArrow
