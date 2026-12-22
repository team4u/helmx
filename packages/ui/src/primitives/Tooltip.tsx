import * as React from 'react'
import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import { useOverlayChildStyle } from './primitive-helpers.js'
import { useFloatingPortalContainer } from './floating-portal-container.js'
import { useWindowCollisionPadding } from './window-viewport.js'
import { useUiScopeId } from '../ui-scope-context.js'
import { joinClass } from '../join-class.js'

export interface TooltipProviderProps extends TooltipPrimitive.TooltipProviderProps {}
const TooltipProviderPresenceContext = React.createContext(false)

export function TooltipProvider({ delayDuration = 300, skipDelayDuration = 150, children, ...props }: TooltipProviderProps) {
  return (
    <TooltipProviderPresenceContext.Provider value={true}>
      <TooltipPrimitive.Provider delayDuration={delayDuration} skipDelayDuration={skipDelayDuration} {...props}>
        {children}
      </TooltipPrimitive.Provider>
    </TooltipProviderPresenceContext.Provider>
  )
}

export function TooltipRoot(props: TooltipPrimitive.TooltipProps) {
  return <TooltipPrimitive.Root {...props} />
}

export interface TooltipTriggerProps extends React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger> {}

function shouldOpenTooltipOnFocus(event: React.FocusEvent<HTMLElement>): boolean {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(hover: none)').matches) return false
  const target = event.currentTarget
  if (typeof target.matches !== 'function') return true
  try { return target.matches(':focus-visible') } catch { return true }
}

export const TooltipTrigger = React.forwardRef<React.ComponentRef<typeof TooltipPrimitive.Trigger>, TooltipTriggerProps>(
  function TooltipTrigger({ onFocus, ...props }, ref) {
    return (
      <TooltipPrimitive.Trigger
        ref={ref}
        {...props}
        onFocus={(e) => {
          onFocus?.(e)
          if (!e.defaultPrevented && !shouldOpenTooltipOnFocus(e)) e.preventDefault()
        }}
      />
    )
  },
)
TooltipTrigger.displayName = 'TooltipTrigger'

export interface TooltipPortalProps extends TooltipPrimitive.TooltipPortalProps {
  inline?: boolean
}

export function TooltipPortal({ children, container, inline = false }: TooltipPortalProps) {
  const target = useFloatingPortalContainer(container)
  return inline || typeof window === 'undefined' ? <>{children}</> : <TooltipPrimitive.Portal container={target}>{children}</TooltipPrimitive.Portal>
}

export interface TooltipContentProps extends React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content> {}

export const TooltipContent = React.forwardRef<React.ComponentRef<typeof TooltipPrimitive.Content>, TooltipContentProps>(
  ({ className = '', sideOffset = 5, side = 'top', align = 'center', children, style, collisionPadding, ...props }, ref) => (
    <TooltipPrimitive.Content
      ref={ref}
      side={side}
      sideOffset={sideOffset}
      align={align}
      data-plugin-id={useUiScopeId()}
      className={joinClass('helmx-tooltip-content', className)}
      style={useOverlayChildStyle(style)}
      collisionPadding={useWindowCollisionPadding(collisionPadding)}
      {...props}
    >
      {children}
    </TooltipPrimitive.Content>
  ),
)
TooltipContent.displayName = 'TooltipContent'

export interface TooltipArrowProps extends React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Arrow> {}

export const TooltipArrow = React.forwardRef<React.ComponentRef<typeof TooltipPrimitive.Arrow>, TooltipArrowProps>(
  ({ className = '', width = 8, height = 4, ...props }, ref) => (
    <TooltipPrimitive.Arrow ref={ref} width={width} height={height} className={joinClass('helmx-tooltip-arrow', className)} {...props} />
  ),
)
TooltipArrow.displayName = 'TooltipArrow'

export interface TooltipProps {
  content: React.ReactNode
  children?: React.ReactElement | null
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  delayDuration?: number
  disabled?: boolean
  inline?: boolean
  className?: string
}

export function Tooltip({
  content, children, side = 'top', align = 'center', sideOffset = 5, open, defaultOpen, onOpenChange,
  delayDuration, disabled = false, inline = false, className = '',
}: TooltipProps) {
  const hasOuterProvider = React.useContext(TooltipProviderPresenceContext)
  if (disabled || !content || !children) return children ?? null
  const triggerChild =
    React.isValidElement<{ title?: string }>(children) && children.props.title !== undefined
      ? React.cloneElement(children, { title: undefined })
      : children
  const root = (
    <TooltipPrimitive.Root open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange} delayDuration={delayDuration}>
      <TooltipTrigger asChild>{triggerChild}</TooltipTrigger>
      <TooltipPortal inline={inline}>
        <TooltipContent side={side} align={align} sideOffset={sideOffset} className={className}>
          {content}
          <TooltipArrow />
        </TooltipContent>
      </TooltipPortal>
    </TooltipPrimitive.Root>
  )
  return hasOuterProvider ? root : <TooltipProvider delayDuration={delayDuration}>{root}</TooltipProvider>
}

Tooltip.Provider = TooltipProvider
Tooltip.Root = TooltipRoot
Tooltip.Trigger = TooltipTrigger
Tooltip.Portal = TooltipPortal
Tooltip.Content = TooltipContent
Tooltip.Arrow = TooltipArrow
