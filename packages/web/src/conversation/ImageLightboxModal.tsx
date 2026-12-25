/** Local fullscreen image lightbox built on `<ModalDialog>` + `<ZoomPanStage>`. */
import type { ReactNode } from 'react'
import { HelmxIcon, ModalDialog, ZoomPanStage, type ZoomPanStageProps } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useImageNaturalSize } from './preview-blob-hooks.js'

export interface ImageLightboxModalProps {
  src: string; alt: string; openExternalUrl?: string; onClose: () => void; inline?: boolean
}

const safeExternalHttpUrl = (raw?: string): string | null => {
  const s = raw?.trim()
  return s && (s.startsWith('https://') || s.startsWith('http://')) ? s : null
}

const isSvgImageSource = (src: string): boolean => {
  const lower = src.trim().toLowerCase()
  return lower.startsWith('data:image/svg+xml') || /\.svg(?:[?#]|$)/.test(lower)
}

export function ImagePreviewStage({ src, alt, allowUpscale, lightbox, controls }: {
  src: string
  alt: string
  allowUpscale: boolean
  lightbox?: boolean
  controls?: Pick<ZoomPanStageProps, 'scale' | 'offset' | 'onScaleChange' | 'onOffsetChange'>
}) {
  const { t } = useWebLocale()
  const { imgRef, naturalSize, onImageLoad } = useImageNaturalSize(src)
  return (
    <ZoomPanStage
      className={lightbox ? 'image-lightbox-stage' : 'preview-modal-image-stage'}
      {...controls}
      intrinsicSize={naturalSize}
      allowUpscale={allowUpscale}
      doubleTapToggleZoom
      showControls
      enableKeyboardShortcuts
      resetKey={src}
      controlsLabels={{ zoomIn: t('conv.preview.zoomIn'), zoomOut: t('conv.preview.zoomOut'), reset: t('common.reset') }}
    >
      <img ref={imgRef} src={src} alt={alt} className={lightbox ? 'image-lightbox-img' : 'preview-modal-image'} draggable={false} onLoad={onImageLoad} />
    </ZoomPanStage>
  )
}

export function ImageLightboxModal({ src, alt, openExternalUrl, onClose, inline }: ImageLightboxModalProps): ReactNode {
  const { t } = useWebLocale()
  const externalHref = safeExternalHttpUrl(openExternalUrl)
  const displayTitle = alt.trim() !== '' ? alt : t('conv.workbench.formatImage')

  return (
    <ModalDialog
      open
      dockable allowDock={false}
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
          <a href={externalHref} target="_blank" rel="noreferrer noopener" className="image-lightbox-open-link" title={t('conv.preview.openOriginal')} aria-label={t('conv.preview.openOriginal')}>
            <HelmxIcon name="external-link" size={12} />
            <span className="pane-action-label">{t('conv.preview.openOriginal')}</span>
          </a>
        ) : undefined
      }
    >
      <ImagePreviewStage lightbox src={src} alt={displayTitle} allowUpscale={isSvgImageSource(src)} />
    </ModalDialog>
  )
}
