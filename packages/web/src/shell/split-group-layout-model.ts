export type SplitGroupLayoutMode = 'auto' | 'columns' | 'rows' | 'grid' | 'primary'
export type SplitGroupAxis = 'column' | 'row'

interface TrackSpan {
  start: number
  end: number
}

type PaneCell = Record<SplitGroupAxis, TrackSpan>

export interface SplitGroupDivider {
  axis: SplitGroupAxis
  index: number
  cross: TrackSpan
  controls: readonly number[]
}

export interface SplitGroupPlan {
  cells: readonly PaneCell[]
  defaults: Record<SplitGroupAxis, readonly number[]>
  dividers: readonly SplitGroupDivider[]
}

export const SPLIT_GROUP_DIVIDER_SIZE = 6

const axes = ['column', 'row'] as const
const crossAxis = { column: 'row', row: 'column' } as const
const minPixels = { column: 220, row: 120 } as const
const equalTracks = (count: number) => Array.from({ length: count }, () => 1 / count)

export function planSplitGroup(layout: SplitGroupLayoutMode, count: number): SplitGroupPlan {
  const primary = count > 1 && (layout === 'primary' || (layout === 'auto' && count === 3))
  const columns = count < 2 || layout === 'rows' ? 1 : layout === 'columns' ? count : primary ? 2 : Math.ceil(Math.sqrt(count))
  const rows = primary ? count - 1 : Math.max(1, Math.ceil(count / columns))
  const cells: PaneCell[] = Array.from({ length: count }, (_, index) => {
    if (primary) {
      return index === 0
        ? { column: { start: 0, end: 1 }, row: { start: 0, end: rows } }
        : { column: { start: 1, end: 2 }, row: { start: index - 1, end: index } }
    }
    const column = index % columns
    const row = Math.floor(index / columns)
    return {
      column: { start: column, end: index === count - 1 ? columns : column + 1 },
      row: { start: row, end: row + 1 },
    }
  })

  const defaults = { column: layout === 'primary' && primary ? [2 / 3, 1 / 3] : equalTracks(columns), row: equalTracks(rows) }
  const dividers: SplitGroupDivider[] = []
  for (const axis of axes) {
    const cross = crossAxis[axis]
    for (let index = 0; index < defaults[axis].length - 1; index++) {
      const controls = cells.flatMap((cell, cellIndex) => cell[axis].end === index + 1 ? [cellIndex] : [])
      if (controls.length === 0) continue
      dividers.push({
        axis, index, controls,
        cross: {
          start: Math.min(...controls.map((cellIndex) => cells[cellIndex]![cross].start)),
          end: Math.max(...controls.map((cellIndex) => cells[cellIndex]![cross].end)),
        },
      })
    }
  }
  return { cells, defaults, dividers }
}

export const splitGroupGridSpan = ({ start, end }: TrackSpan): string => `${start * 2 + 1} / ${end * 2}`
export const splitGroupGridTracks = (shares: readonly number[]): string =>
  shares.map((share) => `minmax(0, ${share}fr)`).join(` ${SPLIT_GROUP_DIVIDER_SIZE}px `)

export interface SplitGroupTrackSizes {
  shares: readonly number[]
  pixels: number
  minShare: number
}

export type SplitGroupSizes = Record<SplitGroupAxis, SplitGroupTrackSizes>

function sizeTracks(defaults: readonly number[], weights: readonly number[], axis: SplitGroupAxis, length: number): SplitGroupTrackSizes {
  const count = defaults.length
  const pixels = Math.max(0, length - (count - 1) * SPLIT_GROUP_DIVIDER_SIZE)
  if (count === 1) return { shares: defaults, pixels, minShare: 0 }
  // Keep separators usable when the stage cannot fit the preferred minimum for every track.
  const minShare = pixels > 0 ? Math.min(minPixels[axis] / pixels, 0.8 / count) : 0.8 / count
  const shares = [...weights]
  let remaining = 1
  let flexible = shares.map((_, index) => index)
  while (flexible.length > 0) {
    const total = flexible.reduce((sum, index) => sum + shares[index]!, 0)
    const pinned = flexible.filter((index) => shares[index]! / total * remaining < minShare)
    if (pinned.length === 0) {
      for (const index of flexible) shares[index] = shares[index]! / total * remaining
      break
    }
    for (const index of pinned) shares[index] = minShare
    remaining -= pinned.length * minShare
    flexible = flexible.filter((index) => !pinned.includes(index))
  }
  return { shares, pixels, minShare }
}

const ratioCount = (tracks: readonly number[]) => tracks.length === 1 ? 0 : tracks.length

// The controlled array stores columns first, then rows, omitting axes with one track.
export function sizeSplitGroup(plan: SplitGroupPlan, ratios: readonly number[] | undefined, width: number, height: number): SplitGroupSizes {
  const columns = ratioCount(plan.defaults.column)
  const rows = ratioCount(plan.defaults.row)
  const valid = ratios?.length === columns + rows && ratios.every((share) => Number.isFinite(share) && share > 0 && share <= 1)
  return {
    column: sizeTracks(plan.defaults.column, valid ? ratios.slice(0, columns) : plan.defaults.column, 'column', width),
    row: sizeTracks(plan.defaults.row, valid ? ratios.slice(columns) : plan.defaults.row, 'row', height),
  }
}

export function resizeSplitGroup(sizes: SplitGroupSizes, { axis, index }: SplitGroupDivider, proposed: number): readonly number[] {
  const { shares, minShare } = sizes[axis]
  const pair = shares[index]! + shares[index + 1]!
  const leading = Math.max(minShare, Math.min(pair - minShare, proposed))
  const next = shares.map((share, i) => i === index ? leading : i === index + 1 ? pair - leading : share)
  return axes.flatMap((key) => key === axis ? next : ratioCount(sizes[key].shares) > 0 ? sizes[key].shares : [])
}
