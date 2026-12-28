import { PINYIN_DICT_RAW } from './pinyin-dict.js'
import type { SearchHighlightRange as SearchHighlightSpan } from './http.js'

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const SEPARATORS_RE = /[\s\-_/:.&()[\]{},·]+/
const ALNUM_RE = /^[a-z0-9]+$/
const EMPTY_READINGS: ReadonlyArray<string> = []

// Everyday/technical polyphonic Hanzi (primary reading first).
const POLYPHONE_RAW =
  '重:zhong,chong 长:chang,zhang 行:xing,hang 角:jiao,jue 调:tiao,diao 模:mo,mu 屏:ping,bing 传:chuan,zhuan 乐:le,yue 着:zhe,zhao,zhuo 得:de,dei 的:de,di 地:di,de 了:le,liao 这:zhe,zhei 还:hai,huan 会:hui,kuai 系:xi,ji 校:xiao,jiao 藏:cang,zang 差:cha,chai 称:cheng,chen 度:du,duo 降:jiang,xiang 率:lv,shuai 圈:quan,juan 省:sheng,xing 盛:sheng,cheng 属:shu,zhu 都:dou,du 参:can,shen 卡:ka,qia 便:bian,pian 曾:ceng,zeng 朝:chao,zhao 弹:dan,tan 落:luo,la 脉:mai,mo 折:zhe,she 谁:shui,shei 似:si,shi 血:xue,xie 择:ze,zhai 扎:zha,za 粘:zhan,nian 削:xue,xiao 壳:ke,qiao 给:gei,ji 奇:qi,ji 佛:fo 嗯:en 帧:zhen,zheng 钥:yao,yue 拓:tuo,ta 伺:si,ci 什:shen,shi 厦:sha,xia 薄:bao,bo 否:fou,pi 咳:ke,hai 藉:jie,ji 畜:xu,chu 轧:zha,ya 咋:za,zha 爪:zhua,zhao 柞:zha,zuo 琢:zhuo,zuo 辟:pi,bi 泊:bo,po 剥:bo,bao 卜:bu,bo 匙:chi,shi 脯:fu,pu 蛤:ha,ge 貉:hao,he 槛:kan,jian 嚼:jiao,jue 咯:ge,lo,ka 埔:pu,bu 茄:qie,jia 吁:xu,yu 数:shu,shuo 说:shuo,shui 宿:su,xiu 秘:mi,bi 强:qiang,jiang 恶:e,wu 露:lu,lou 塞:sai,se 和:he,huo 禅:chan,shan 澄:cheng,deng 臭:chou,xiu'

let charPinyinIndex: Map<string, ReadonlyArray<string>> | null = null

function getCharPinyinIndex(): Map<string, ReadonlyArray<string>> {
  if (charPinyinIndex !== null) return charPinyinIndex
  const map = new Map<string, string[]>()
  for (const entry of POLYPHONE_RAW.split(' ')) {
    const colon = entry.indexOf(':')
    map.set(entry.slice(0, colon), entry.slice(colon + 1).split(','))
  }
  for (const entry of PINYIN_DICT_RAW.split(' ')) {
    const colon = entry.indexOf(':')
    const syllable = entry.slice(0, colon)
    for (const ch of entry.slice(colon + 1)) {
      const existing = map.get(ch)
      if (existing === undefined) map.set(ch, [syllable])
      else if (!existing.includes(syllable)) existing.push(syllable)
    }
  }
  return (charPinyinIndex = map)
}

function hasCjkChars(text: string): boolean {
  return CJK_CHAR_RE.test(text)
}

export function getCharPinyins(ch: string): ReadonlyArray<string> {
  return CJK_CHAR_RE.test(ch) ? (getCharPinyinIndex().get(ch) ?? EMPTY_READINGS) : EMPTY_READINGS
}

interface TextUnit {
  start: number
  end: number
  readings: ReadonlyArray<string>
  isBoundary: boolean
  isCjk: boolean
}

function tokenizeForPinyin(text: string): TextUnit[] {
  const units: TextUnit[] = []
  let atBoundary = true
  let prevWasLower = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (SEPARATORS_RE.test(ch)) {
      atBoundary = true
      prevWasLower = false
      continue
    }
    if (CJK_CHAR_RE.test(ch)) {
      const readings = getCharPinyins(ch)
      if (readings.length > 0) units.push({ start: i, end: i + 1, readings, isBoundary: true, isCjk: true })
      atBoundary = true
      prevWasLower = false
      continue
    }
    const isUpper = ch >= 'A' && ch <= 'Z'
    const isLower = ch >= 'a' && ch <= 'z'
    if (isUpper || isLower || (ch >= '0' && ch <= '9')) {
      units.push({ start: i, end: i + 1, readings: [ch.toLowerCase()], isBoundary: atBoundary || (isUpper && prevWasLower), isCjk: false })
      atBoundary = false
      prevWasLower = isLower
    } else {
      atBoundary = true
      prevWasLower = false
    }
  }
  return units
}

export interface PinyinMatchResult {
  mode: 'full' | 'initials' | 'fuzzy'
  tier: 1 | 2 | 3
  score: number
  spans: SearchHighlightSpan[]
}

function mergeSpans(spans: SearchHighlightSpan[]): SearchHighlightSpan[] {
  if (spans.length === 0) return []
  const merged: SearchHighlightSpan[] = []
  for (const s of spans.slice().sort((a, b) => a.start - b.start || a.end - b.end)) {
    const prev = merged[merged.length - 1]
    if (prev !== undefined && s.start <= prev.end) prev.end = Math.max(prev.end, s.end)
    else merged.push({ start: s.start, end: s.end })
  }
  return merged
}

export function matchChinesePinyin(text: string, queryLower: string): PinyinMatchResult | null {
  if (queryLower.length < 2 || !ALNUM_RE.test(queryLower) || !hasCjkChars(text)) return null
  const units = tokenizeForPinyin(text)
  if (units.length === 0) return null

  // Alternative readings can lead to the same dead end. The depth budget is fixed per start unit.
  const failed = new Set<number>()
  const tryContiguousFrom = (
    unitIdx: number,
    qPos: number,
    depth: number,
  ): { spans: SearchHighlightSpan[]; completeCjkSyllables: number; multiCharCjkSteps: number } | null => {
    if (qPos >= queryLower.length) return { spans: [], completeCjkSyllables: 0, multiCharCjkSteps: 0 }
    if (unitIdx >= units.length || depth > 64) return null
    const state = unitIdx * queryLower.length + qPos
    if (failed.has(state)) return null
    const unit = units[unitIdx]!
    const remaining = queryLower.slice(qPos)
    for (const reading of unit.readings) {
      if (remaining.startsWith(reading)) {
        const rest = tryContiguousFrom(unitIdx + 1, qPos + reading.length, depth + 1)
        if (rest !== null) {
          return {
            spans: [{ start: unit.start, end: unit.end }, ...rest.spans],
            completeCjkSyllables: rest.completeCjkSyllables + (unit.isCjk ? 1 : 0),
            multiCharCjkSteps: rest.multiCharCjkSteps + (unit.isCjk && reading.length >= 2 ? 1 : 0),
          }
        }
      } else if (reading.startsWith(remaining) && remaining.length >= 1) {
        return { spans: [{ start: unit.start, end: unit.end }], completeCjkSyllables: 0, multiCharCjkSteps: unit.isCjk && remaining.length >= 2 ? 1 : 0 }
      }
      if (unit.isCjk && remaining.length > 1 && reading[0] === remaining[0]) {
        const rest = tryContiguousFrom(unitIdx + 1, qPos + 1, depth + 1)
        if (rest !== null) {
          return { spans: [{ start: unit.start, end: unit.end }, ...rest.spans], completeCjkSyllables: rest.completeCjkSyllables, multiCharCjkSteps: rest.multiCharCjkSteps }
        }
      }
    }
    failed.add(state)
    return null
  }

  for (let startIdx = 0; startIdx < units.length; startIdx += 1) {
    if (!units[startIdx]!.isBoundary && startIdx > 0) continue
    failed.clear()
    const match = tryContiguousFrom(startIdx, 0, 0)
    if (match !== null && match.completeCjkSyllables >= 1 && match.multiCharCjkSteps >= 1 && match.spans.some((_, i) => units[startIdx + i]?.isCjk)) {
      const exactFull = startIdx === 0 && match.spans.length === units.length && match.completeCjkSyllables === units.filter((u) => u.isCjk).length
      return startIdx === 0
        ? { mode: 'full', tier: 1, score: exactFull ? 895 : 870, spans: mergeSpans(match.spans) }
        : { mode: 'full', tier: 2, score: 745, spans: mergeSpans(match.spans) }
    }
  }

  const boundaryUnits = units.filter((u) => u.isBoundary)
  if (boundaryUnits.length >= queryLower.length) {
    const matchInitialsAt = (startIdx: number): SearchHighlightSpan[] | null => {
      const spans: SearchHighlightSpan[] = []
      for (let i = 0; i < queryLower.length; i += 1) {
        const u = boundaryUnits[startIdx + i]!
        if (!u.readings.some((r) => r[0] === queryLower[i])) return null
        spans.push({ start: u.start, end: u.end })
      }
      return spans
    }
    const fromHead = matchInitialsAt(0)
    if (fromHead !== null) {
      return { mode: 'initials', tier: 1, score: boundaryUnits.length === queryLower.length ? 860 : 835, spans: mergeSpans(fromHead) }
    }
    for (let startIdx = 1; startIdx <= boundaryUnits.length - queryLower.length; startIdx += 1) {
      const sub = matchInitialsAt(startIdx)
      if (sub !== null) return { mode: 'initials', tier: 2, score: 710, spans: mergeSpans(sub) }
    }

    const matchedIndices: number[] = []
    let cursor = 0
    for (let qi = 0; qi < queryLower.length; qi += 1) {
      let found = -1
      for (let bi = cursor; bi < boundaryUnits.length; bi += 1) {
        if (boundaryUnits[bi]!.readings.some((r) => r[0] === queryLower[qi])) { found = bi; break }
      }
      if (found === -1) return null
      matchedIndices.push(found)
      cursor = found + 1
    }
    const spanLen = matchedIndices[matchedIndices.length - 1]! - matchedIndices[0]! + 1
    if (spanLen <= queryLower.length * 2 + 2) {
      return {
        mode: 'fuzzy',
        tier: 3,
        score: Math.max(410, 500 - (spanLen - queryLower.length) * 12),
        spans: mergeSpans(matchedIndices.map((bi) => ({ start: boundaryUnits[bi]!.start, end: boundaryUnits[bi]!.end }))),
      }
    }
  }
  return null
}

export function findPinyinHighlightSpans(text: string, tokens: ReadonlyArray<string>): SearchHighlightSpan[] {
  if (text === '' || tokens.length === 0 || !hasCjkChars(text)) return []
  const spans: SearchHighlightSpan[] = []
  for (const tok of tokens) {
    const clean = tok.toLowerCase()
    if (clean.length < 2 || !ALNUM_RE.test(clean)) continue
    const match = matchChinesePinyin(text, clean)
    if (match !== null) spans.push(...match.spans)
  }
  return mergeSpans(spans)
}
