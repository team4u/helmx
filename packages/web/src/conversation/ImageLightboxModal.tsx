/**
 * Local fullscreen image lightbox built on `<ModalDialog>` + `<ZoomPanStage>`.
 * Never writes external image URLs into URL-hash `ActiveModal` state.
 */
import type { ReactNode } from 'react'
import { HelmxIcon, ModalDialog, ZoomPanStage } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useImageNaturalSize } from './use-image-natural-size.js'

export interface ImageLightboxModalProps {
  src: string
  alt: string
  /** Optional http(s) URL to offer an explicit "open original" link in the header. */
  openExternalUrl?: string
  onClose: () => void
  /** Force inline rendering (useful in DOM tests without body portal). */
  inline?: boolean
}

function safeExternalHttpUrl(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) return trimmed
  return null
}

function isSvgImageSource(src: string): boolean {
  const lower = src.trim().toLowerCase()
  return lower.startsWith('data:image/svg+xml') || /\.svg(?:[?#]|$)/.test(lower)
}

export function ImageLightboxModal({
  src,
  alt,
  openExternalUrl,
  onClose,
  inline,
}: ImageLightboxModalProps): ReactNode {
  const { t } = useWebLocale()
  const externalHref = safeExternalHttpUrl(openExternalUrl)
  const displayTitle = alt.trim() !== '' ? alt : t('conv.workbench.formatImage')
  const { imgRef, naturalSize, onImageLoad } = useImageNaturalSize(src)

  return (
    <ModalDialog
      open
      dockable
      windowTitle={displayTitle}
      inline={inline}
      onClose={onClose}
      size="fullscreen"
      flushBody
      icon="eye"
      title={<span className="preview-modal-title" title={displayTitle}>{displayTitle}</span>}
      closeLabel={t('conv.artifact.closeAria')}
      className="preview-modal image-lightbox-modal"
      headerActions={
        externalHref !== null ? (
          <a
            href={externalHref}
            target="_blank"
            rel="noreferrer noopener"
            className="image-lightbox-open-link"
            title={t('conv.preview.openOriginal')}
            aria-label={t('conv.preview.openOriginal')}
          >
            <HelmxIcon name="external-link" size={12} />
            <span className="pane-action-label">{t('conv.preview.openOriginal')}</span>
          </a>
        ) : undefined
      }
    >
      <ZoomPanStage
        className="image-lightbox-stage"
        intrinsicSize={naturalSize}
        allowUpscale={isSvgImageSource(src)}
        doubleTapToggleZoom
        showControls
        enableKeyboardShortcuts
        resetKey={src}
        controlsLabels={{
          zoomIn: t('conv.preview.zoomIn'),
          zoomOut: t('conv.preview.zoomOut'),
          reset: t('conv.preview.zoomReset'),
        }}
      >
        <img
          ref={imgRef}
          src={src}
          alt={displayTitle}
          className="image-lightbox-img"
          draggable={false}
          onLoad={onImageLoad}
        />
      </ZoomPanStage>
    </ModalDialog>
  )
}
