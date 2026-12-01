/**
 * Pure geometry and state-transform helpers for `ZoomPanStage`:
 * - scale clamping with stable 2-decimal precision;
 * - aspect-preserving contain fit (with optional vector upscaling);
 * - anchor-preserving zoom step;
 * - midpoint-anchored two-finger pinch transform;
 * - double-click / double-tap zoom toggle or reset.
 */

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
  /** Allow upscaling small vector diagrams so they fill the viewport cleanly at 100%. */
  allowUpscale?: boolean
  /** Upper bound on initial contain upscaling when `allowUpscale` is enabled. */
  maxUpscale?: number
}

export function clampZoomScale(
  scale: number,
  minScale: number = ZOOM_PAN_MIN_SCALE,
  maxScale: number = ZOOM_PAN_MAX_SCALE,
): number {
  if (!Number.isFinite(scale)) return 1
  return Math.min(maxScale, Math.max(minScale, Number(scale.toFixed(2))))
}

/**
 * Compute the 100%-scale (`scale = 1`) base layout box that fits `intrinsic`
 * cleanly inside `stage` with symmetric padding, preserving aspect ratio.
 */
export function computeContainSize(
  intrinsic: ZoomPanSize,
  stage: ZoomPanSize,
  options?: ComputeContainSizeOptions,
): ZoomPanSize | null {
  if (
    !Number.isFinite(intrinsic.width) ||
    !Number.isFinite(intrinsic.height) ||
    !Number.isFinite(stage.width) ||
    !Number.isFinite(stage.height) ||
    intrinsic.width <= 0 ||
    intrinsic.height <= 0 ||
    stage.width <= 0 ||
    stage.height <= 0
  ) {
    return null
  }
  const padding = options?.padding ?? ZOOM_PAN_DEFAULT_PADDING
  const availW = Math.max(64, stage.width - padding * 2)
  const availH = Math.max(64, stage.height - padding * 2)
  const rawRatio = Math.min(availW / intrinsic.width, availH / intrinsic.height)
  const maxRatio =
    options?.allowUpscale === true ? (options.maxUpscale ?? ZOOM_PAN_DEFAULT_MAX_UPSCALE) : 1
  const ratio = Math.min(rawRatio, maxRatio)

  return {
    width: Math.max(1, Math.round(intrinsic.width * ratio)),
    height: Math.max(1, Math.round(intrinsic.height * ratio)),
  }
}

/**
 * Step zoom scale by `delta` while keeping `anchorOffset` (relative to stage
 * center; defaults to `{ x: 0, y: 0 }`) stationary on screen.
 */
export function computeZoomStep(
  currentScale: number,
  currentOffset: ZoomPanOffset,
  delta: number,
  minScale: number = ZOOM_PAN_MIN_SCALE,
  maxScale: number = ZOOM_PAN_MAX_SCALE,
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

export function pointerDistance(a: ZoomPanOffset, b: ZoomPanOffset): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

export function pointerMidpoint(a: ZoomPanOffset, b: ZoomPanOffset): ZoomPanOffset {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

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

/**
 * Compute new scale and translation offset for a two-pointer pinch gesture,
 * keeping the local point under `startMidpoint` anchored to `currentMidpoint`.
 */
export function computePinchTransform(input: ComputePinchTransformInput): {
  scale: number
  offset: ZoomPanOffset
} {
  const {
    startDist,
    currentDist,
    startScale,
    startOffset,
    startMidpoint,
    currentMidpoint,
    stageCenter,
    minScale,
    maxScale,
  } = input

  if (!Number.isFinite(startDist) || startDist <= 0 || !Number.isFinite(currentDist) || startScale <= 0) {
    return {
      scale: clampZoomScale(startScale, minScale, maxScale),
      offset: {
        x: Math.round(startOffset.x + (currentMidpoint.x - startMidpoint.x)),
        y: Math.round(startOffset.y + (currentMidpoint.y - startMidpoint.y)),
      },
    }
  }

  const nextScale = clampZoomScale(startScale * (currentDist / startDist), minScale, maxScale)
  const ratio = nextScale / startScale
  const m0x = startMidpoint.x - stageCenter.x
  const m0y = startMidpoint.y - stageCenter.y
  const m1x = currentMidpoint.x - stageCenter.x
  const m1y = currentMidpoint.y - stageCenter.y

  return {
    scale: nextScale,
    offset: {
      x: Math.round(m1x - (m0x - startOffset.x) * ratio),
      y: Math.round(m1y - (m0y - startOffset.y) * ratio),
    },
  }
}

export function computeDoubleTapZoom(
  currentScale: number,
  minScale: number,
  maxScale: number,
  toggle: boolean,
): { scale: number; offset: ZoomPanOffset } {
  if (toggle && Math.abs(currentScale - 1) < 0.05) {
    return {
      scale: clampZoomScale(Math.min(maxScale, 2), minScale, maxScale),
      offset: { x: 0, y: 0 },
    }
  }
  return {
    scale: clampZoomScale(1, minScale, maxScale),
    offset: { x: 0, y: 0 },
  }
}
