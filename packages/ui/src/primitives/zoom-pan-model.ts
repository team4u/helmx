export const ZOOM_PAN_MIN_SCALE = 0.25
export const ZOOM_PAN_MAX_SCALE = 8
export const ZOOM_PAN_STEP = 0.2
export const ZOOM_PAN_DEFAULT_PADDING = 24
export const ZOOM_PAN_DEFAULT_MAX_UPSCALE = 4

export interface ZoomPanOffset {
  x: number
  y: number
}

export interface ZoomPanSize {
  width: number
  height: number
}

export interface ComputeContainSizeOptions {
  padding?: number
  allowUpscale?: boolean
  maxUpscale?: number
}

export function clampZoomScale(scale: number, minScale = ZOOM_PAN_MIN_SCALE, maxScale = ZOOM_PAN_MAX_SCALE): number {
  return Number.isFinite(scale) ? Math.min(maxScale, Math.max(minScale, Number(scale.toFixed(2)))) : 1
}

export function computeContainSize(intrinsic: ZoomPanSize, stage: ZoomPanSize, options?: ComputeContainSizeOptions): ZoomPanSize | null {
  if (
    !Number.isFinite(intrinsic.width) || !Number.isFinite(intrinsic.height) ||
    !Number.isFinite(stage.width) || !Number.isFinite(stage.height) ||
    intrinsic.width <= 0 || intrinsic.height <= 0 || stage.width <= 0 || stage.height <= 0
  ) {
    return null
  }
  const pad = (options?.padding ?? ZOOM_PAN_DEFAULT_PADDING) * 2
  const rawRatio = Math.min(Math.max(64, stage.width - pad) / intrinsic.width, Math.max(64, stage.height - pad) / intrinsic.height)
  const ratio = Math.min(rawRatio, options?.allowUpscale ? (options.maxUpscale ?? ZOOM_PAN_DEFAULT_MAX_UPSCALE) : 1)
  return { width: Math.max(1, Math.round(intrinsic.width * ratio)), height: Math.max(1, Math.round(intrinsic.height * ratio)) }
}

export function computeZoomStep(
  currentScale: number,
  currentOffset: ZoomPanOffset,
  delta: number,
  minScale = ZOOM_PAN_MIN_SCALE,
  maxScale = ZOOM_PAN_MAX_SCALE,
  anchorOffset: ZoomPanOffset = { x: 0, y: 0 },
): { scale: number; offset: ZoomPanOffset } {
  const safeCurrent = Number.isFinite(currentScale) && currentScale > 0 ? currentScale : 1
  const nextScale = clampZoomScale(safeCurrent + delta, minScale, maxScale)
  const ratio = nextScale / safeCurrent
  return {
    scale: nextScale,
    offset: {
      x: Math.round(anchorOffset.x - (anchorOffset.x - currentOffset.x) * ratio),
      y: Math.round(anchorOffset.y - (anchorOffset.y - currentOffset.y) * ratio),
    },
  }
}

export const pointerDistance = (a: ZoomPanOffset, b: ZoomPanOffset): number => Math.hypot(a.x - b.x, a.y - b.y)
export const pointerMidpoint = (a: ZoomPanOffset, b: ZoomPanOffset): ZoomPanOffset => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

export interface ComputePinchTransformInput {
  startDist: number
  currentDist: number
  startScale: number
  startOffset: ZoomPanOffset
  startMidpoint: ZoomPanOffset
  currentMidpoint: ZoomPanOffset
  stageCenter: ZoomPanOffset
  minScale: number
  maxScale: number
}

export function computePinchTransform({
  startDist, currentDist, startScale, startOffset, startMidpoint, currentMidpoint, stageCenter, minScale, maxScale,
}: ComputePinchTransformInput): { scale: number; offset: ZoomPanOffset } {
  if (!Number.isFinite(startDist) || startDist <= 0 || !Number.isFinite(currentDist) || startScale <= 0) {
    return {
      scale: clampZoomScale(startScale, minScale, maxScale),
      offset: { x: Math.round(startOffset.x + currentMidpoint.x - startMidpoint.x), y: Math.round(startOffset.y + currentMidpoint.y - startMidpoint.y) },
    }
  }
  const nextScale = clampZoomScale(startScale * (currentDist / startDist), minScale, maxScale)
  const ratio = nextScale / startScale
  return {
    scale: nextScale,
    offset: {
      x: Math.round(currentMidpoint.x - stageCenter.x - (startMidpoint.x - stageCenter.x - startOffset.x) * ratio),
      y: Math.round(currentMidpoint.y - stageCenter.y - (startMidpoint.y - stageCenter.y - startOffset.y) * ratio),
    },
  }
}

export function computeDoubleTapZoom(currentScale: number, minScale: number, maxScale: number, toggle: boolean): { scale: number; offset: ZoomPanOffset } {
  const target = toggle && Math.abs(currentScale - 1) < 0.05 ? Math.min(maxScale, 2) : 1
  return { scale: clampZoomScale(target, minScale, maxScale), offset: { x: 0, y: 0 } }
}
