/**
 * Tracks an `<img>` element's decoded `naturalWidth` × `naturalHeight` so
 * `ZoomPanStage` can zoom by real layout dimensions instead of stretching a
 * downsampled 1x GPU layer texture.
 */
import { useCallback, useEffect, useRef, useState, type RefObject, type SyntheticEvent } from 'react'
import type { ZoomPanSize } from '@helmx/ui'

export interface UseImageNaturalSizeResult {
  imgRef: RefObject<HTMLImageElement | null>
  naturalSize: ZoomPanSize | null
  onImageLoad: (event: SyntheticEvent<HTMLImageElement>) => void
}

function readNaturalSize(el: HTMLImageElement | null): ZoomPanSize | null {
  if (el === null) return null
  const { naturalWidth, naturalHeight } = el
  if (naturalWidth > 0 && naturalHeight > 0) {
    return { width: naturalWidth, height: naturalHeight }
  }
  return null
}

export function useImageNaturalSize(src: string | null): UseImageNaturalSizeResult {
  const imgRef = useRef<HTMLImageElement | null>(null)
  const [naturalSize, setNaturalSize] = useState<ZoomPanSize | null>(null)

  useEffect(() => {
    if (src === null || src === '') {
      setNaturalSize(null)
      return
    }
    const el = imgRef.current
    if (el !== null && el.complete) {
      const immediate = readNaturalSize(el)
      setNaturalSize(immediate)
      return
    }
    setNaturalSize(null)
  }, [src])

  const onImageLoad = useCallback((event: SyntheticEvent<HTMLImageElement>): void => {
    const measured = readNaturalSize(event.currentTarget)
    if (measured !== null) {
      setNaturalSize((prev) =>
        prev !== null && prev.width === measured.width && prev.height === measured.height ? prev : measured,
      )
    }
  }, [])

  return { imgRef, naturalSize, onImageLoad }
}
