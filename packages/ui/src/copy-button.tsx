import { useEffect, useRef, useState } from 'react'
import { copyToClipboard } from './clipboard.js'
import { HelmxIcon, type HelmxIconName } from './icons.js'
import { joinClass } from './join-class.js'
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRoot,
  DropdownMenuTrigger,
} from './primitives/DropdownMenu.js'
import { useUiTranslator } from './ui-locale-context.js'
import { uiCopy } from './ui-copy.js'

export interface CopyOption {
  id: string
  label: string
  text: string
  description?: string
  icon?: HelmxIconName
}

export interface CopyButtonProps {
  /** Single-value copy text; optional when `options` is supplied. */
  text?: string
  /**
   * Optional multi-option copy list:
   * - 0 items: falls back to `text` (renders null if `text` is also omitted).
   * - 1 item: collapses to direct single-click copy (no dropdown, no chevron).
   * - >= 2 items: renders an integrated `[copy ▾]` trigger opening a Radix DropdownMenu.
   */
  options?: ReadonlyArray<CopyOption>
  label?: string
  /**
   * When `true` and `label` is provided, renders the visible label inside
   * `<span className="pane-action-label">` so narrow toolbars/panes (`<= 680px`)
   * collapse the button to a compact `28×28` square icon button automatically
   * via the shared `.pane-action-label` contract.
   */
  responsiveLabel?: boolean
  title?: string
  className?: string
  menuAlign?: 'start' | 'center' | 'end'
  menuSide?: 'top' | 'bottom' | 'left' | 'right'
  menuInline?: boolean
}

/**
 * Copy button: switches to a check icon for 1.5s on success and a warning hint
 * on failure so errors are never silently swallowed. Supports both single-text
 * direct copy and multi-option dropdown menus (`options`).
 */
export function CopyButton({
  text,
  options,
  label,
  responsiveLabel = false,
  title,
  className = 'btn btn-ghost btn-sm',
  menuAlign = 'end',
  menuSide = 'bottom',
  menuInline = false,
}: CopyButtonProps) {
  const t = useUiTranslator()
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  const menuOptions = options !== undefined && options.length > 0 ? options : undefined
  const isMenuMode = menuOptions !== undefined && menuOptions.length >= 2
  const directText = !isMenuMode
    ? (menuOptions?.length === 1 ? menuOptions[0]!.text : text)
    : undefined
  const sourceKey = isMenuMode
    ? `menu:${menuOptions.map((o) => `${o.id}\0${o.text}`).join('\0')}`
    : `direct:${directText ?? ''}`
  const [prevSourceKey, setPrevSourceKey] = useState(sourceKey)
  if (prevSourceKey !== sourceKey) {
    setPrevSourceKey(sourceKey)
    if (copied) setCopied(false)
    if (failed) setFailed(false)
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])

  const performCopy = async (value: string): Promise<void> => {
    const ok = await copyToClipboard(value)
    if (!mountedRef.current) return
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    if (ok) {
      setCopied(true)
      setFailed(false)
      timerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopied(false)
      }, 1500)
    } else {
      setCopied(false)
      setFailed(true)
      timerRef.current = setTimeout(() => {
        if (mountedRef.current) setFailed(false)
      }, 2000)
    }
  }

  if (!isMenuMode && directText === undefined) {
    return null
  }

  const stateIconName: HelmxIconName = copied ? 'check' : failed ? 'alert-circle' : 'copy'
  const visibleLabel = label !== undefined
    ? (copied ? t(uiCopy.copied) : failed ? t(uiCopy.copyFailed) : label)
    : null
  const ariaLabel = copied
    ? t(uiCopy.copied)
    : failed
      ? t(uiCopy.copyFailed)
      : (label ?? t(uiCopy.copy))

  if (!isMenuMode) {
    return (
      <button
        type="button"
        className={className}
        data-copied={copied ? 'true' : undefined}
        data-copy-failed={failed ? 'true' : undefined}
        onClick={(e) => {
          e.stopPropagation()
          void performCopy(directText!)
        }}
        title={copied ? t(uiCopy.copied) : failed ? t(uiCopy.copyFailureHint) : (title ?? t(uiCopy.copy))}
        aria-label={ariaLabel}
      >
        <HelmxIcon name={stateIconName} size={12} />
        {visibleLabel !== null ? (
          <span className={responsiveLabel ? 'pane-action-label' : undefined}>{visibleLabel}</span>
        ) : null}
      </button>
    )
  }

  return (
    <DropdownMenuRoot>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={joinClass(className, 'helmx-copy-menu-trigger')}
          data-copied={copied ? 'true' : undefined}
          data-copy-failed={failed ? 'true' : undefined}
          onClick={(e) => {
            e.stopPropagation()
          }}
          title={copied ? t(uiCopy.copied) : failed ? t(uiCopy.copyFailureHint) : (title ?? t(uiCopy.copyOptions))}
          aria-label={ariaLabel}
        >
          <HelmxIcon name={stateIconName} size={12} />
          {visibleLabel !== null ? (
            <span className={responsiveLabel ? 'pane-action-label' : undefined}>{visibleLabel}</span>
          ) : null}
          <HelmxIcon name="chevron-down" size={9} className="helmx-copy-menu-chevron" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        portalled
        inline={menuInline}
        side={menuSide}
        align={menuAlign}
        sideOffset={6}
        className="helmx-copy-menu-content"
      >
        {menuOptions.map((opt) => (
          <DropdownMenuItem
            key={opt.id}
            icon={opt.icon}
            description={opt.description}
            onClick={(e) => {
              e.stopPropagation()
            }}
            onSelect={() => {
              void performCopy(opt.text)
            }}
          >
            {opt.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenuRoot>
  )
}
