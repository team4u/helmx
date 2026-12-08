/**
 * Consolidated inline tag primitives (SSR safe, Fast Refresh compliant):
 * `Badge`, `MonoId`, `ModelBadge`, and `Kbd`.
 */
import * as React from 'react'
import type { ReactNode } from 'react'
import { formatModelShortName } from '@helmx/protocol/browser'
import { CopyButton } from '../copy-button.js'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'err'

export interface BadgeProps extends React.ComponentPropsWithoutRef<'span'> {
  /** Semantic tone (default `'neutral'`). */
  tone?: BadgeTone
  /** Optional leading icon: HelmxIcon name string or custom ReactNode. */
  icon?: string | React.ReactNode
  /** Apply monospace typography (`.mono`) for IDs, tokens, or numeric counts. */
  mono?: boolean
}

const TONE_CLASS: Record<BadgeTone, string> = {
  neutral: 'badge badge-neutral',
  accent: 'badge badge-accent',
  ok: 'badge badge-ok',
  warn: 'badge badge-warn',
  err: 'badge badge-err',
}

export const Badge = React.forwardRef<HTMLSpanElement, BadgeProps>(function Badge(
  { tone = 'neutral', icon, mono = false, className, children, ...rest },
  ref,
) {
  const leading =
    icon === undefined || icon === null || icon === false
      ? null
      : typeof icon === 'string'
        ? <HelmxIcon name={icon} size={11} />
        : icon
  return (
    <span
      ref={ref}
      className={joinClass(TONE_CLASS[tone], mono ? 'mono' : undefined, className)}
      {...rest}
    >
      {leading}
      {children !== undefined && children !== null && children !== false ? <span>{children}</span> : null}
    </span>
  )
})

export interface MonoIdProps extends React.ComponentPropsWithoutRef<'span'> {
  /** Full raw identifier copied to the clipboard and shown in the hover title. */
  value: string
  /** Optional shortened/formatted text rendered inside `<code>` (defaults to `value`). */
  display?: React.ReactNode
  /** Show an inline copy button (default `true`). */
  copyable?: boolean
  /** Optional visible label passed to `CopyButton`. */
  copyLabel?: string
}

export const MonoId = React.forwardRef<HTMLSpanElement, MonoIdProps>(function MonoId(
  { value, display, copyable = true, copyLabel, className, ...rest },
  ref,
) {
  return (
    <span ref={ref} className={joinClass('helmx-mono-id', className)} {...rest}>
      <code className="helmx-mono-id-code" title={value}>
        {display ?? value}
      </code>
      {copyable ? (
        <CopyButton
          text={value}
          label={copyLabel}
          className={
            copyLabel !== undefined
              ? 'btn btn-ghost btn-xs helmx-mono-id-copy'
              : 'btn btn-ghost btn-icon-xs helmx-mono-id-copy'
          }
        />
      ) : null}
    </span>
  )
})

export interface ModelBadgeProps {
  /** Model identifier (`provider/model`, `tier/<id>`, or bare model ID). */
  model?: string
  /** Effective thinking / reasoning level (empty or `'off'` is omitted). */
  thinkingLevel?: string
  className?: string
}

export function ModelBadge({ model, thinkingLevel, className }: ModelBadgeProps): ReactNode {
  const shortName = formatModelShortName(model)
  if (shortName === '') return null
  const rawModel = model?.trim() ?? shortName
  const rawLevel = thinkingLevel?.trim() ?? ''
  const showLevel = rawLevel !== '' && rawLevel !== 'off'
  const tooltip = showLevel ? `${rawModel} · thinking: ${rawLevel}` : rawModel

  return (
    <Badge
      tone="neutral"
      mono
      className={joinClass('helmx-model-badge', className)}
      title={tooltip}
    >
      <span className="helmx-model-badge-name">{shortName}</span>
      {showLevel ? (
        <>
          <span className="helmx-model-badge-sep" aria-hidden="true">·</span>
          <span className="helmx-model-badge-level">{rawLevel}</span>
        </>
      ) : null}
    </Badge>
  )
}

export type KbdSize = 'sm' | 'md'

export interface KbdProps extends React.ComponentPropsWithoutRef<'kbd'> {
  /** Keycap height tier: `'md'` (default, 20px) or `'sm'` (18px for compact inline hints). */
  size?: KbdSize
  /** Hide automatically on narrow viewports (`<= 680px`) and coarse touch devices. */
  desktopOnly?: boolean
}

export const Kbd = React.forwardRef<HTMLElement, KbdProps>(function Kbd(
  { size = 'md', desktopOnly = false, className, ...rest },
  ref,
) {
  return (
    <kbd
      ref={ref}
      className={joinClass(
        'helmx-kbd',
        size === 'sm' ? 'helmx-kbd-sm' : undefined,
        desktopOnly ? 'helmx-kbd-desktop-only' : undefined,
        className,
      )}
      {...rest}
    />
  )
})
