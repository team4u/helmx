/**
 * Zero-dependency Chinese Pinyin, Pinyin initial, and mixed CJK/ASCII
 * matching + UTF-16 highlight span extraction for Omnibox.
 *
 * Uses CLDR `Intl.Collator('zh-CN-u-co-pinyin')` binary search over verified
 * Mandarin syllable boundaries (covering ~20,900+ CJK Unified Ideographs with
 * O(1) per-character memoization) plus a curated polyphone reading map for
 * common UI/technical characters (`重`, `长`, `行`, `角`, `调`, `模`, etc.).
 */
import type { SearchHighlightSpan } from './types.js'

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

// Verified against CLDR `zh-CN-u-co-pinyin` primary sort order.
const SYLLABLE_BOUNDARIES: ReadonlyArray<readonly [syllable: string, char: string]> = [
  ['a', '吖'], ['ai', '哎'], ['an', '安'], ['ang', '昂'], ['ao', '熬'],
  ['ba', '八'], ['bai', '白'], ['ban', '班'], ['bang', '邦'], ['bao', '包'],
  ['bei', '悲'], ['ben', '奔'], ['beng', '崩'], ['bi', '逼'], ['bian', '边'],
  ['biao', '标'], ['bie', '憋'], ['bin', '宾'], ['bing', '冫'], ['bo', '波'], ['bu', '不'],
  ['ca', '擦'], ['cai', '猜'], ['can', '餐'], ['cang', '仓'], ['cao', '操'],
  ['ce', '侧'], ['cen', '岑'], ['ceng', '曾'], ['cha', '插'], ['chai', '拆'],
  ['chan', '掺'], ['chang', '昌'], ['chao', '抄'], ['che', '车'], ['chen', '尘'],
  ['cheng', '撑'], ['chi', '吃'], ['chong', '充'], ['chou', '抽'], ['chu', '出'],
  ['chuai', '揣'], ['chuan', '川'], ['chuang', '窗'], ['chui', '吹'], ['chun', '春'],
  ['chuo', '戳'], ['ci', '雌'], ['cong', '聪'], ['cou', '凑'], ['cu', '粗'],
  ['cuan', '窜'], ['cui', '催'], ['cun', '村'], ['cuo', '搓'],
  ['da', '搭'], ['dai', '呆'], ['dan', '单'], ['dang', '当'], ['dao', '刀'],
  ['de', '德'], ['deng', '灯'], ['di', '低'], ['dia', '嗲'], ['dian', '颠'],
  ['diao', '刁'], ['die', '爹'], ['ding', '丁'], ['diu', '丢'], ['dong', '东'],
  ['dou', '都'], ['du', '督'], ['duan', '端'], ['dui', '堆'], ['dun', '敦'], ['duo', '多'],
  ['e', '鹅'], ['ei', '诶'], ['en', '恩'], ['er', '儿'],
  ['fa', '发'], ['fan', '帆'], ['fang', '方'], ['fei', '飞'], ['fen', '分'],
  ['feng', '风'], ['fo', '坲'], ['fou', '否'], ['fu', '夫'],
  ['ga', '嘎'], ['gai', '该'], ['gan', '干'], ['gang', '刚'], ['gao', '高'],
  ['ge', '哥'], ['gei', '给'], ['gen', '根'], ['geng', '更'], ['gong', '工'],
  ['gou', '勾'], ['gu', '估'], ['gua', '瓜'], ['guai', '乖'], ['guan', '关'],
  ['guang', '光'], ['gui', '归'], ['gun', '滚'], ['guo', '锅'],
  ['ha', '哈'], ['hai', '嗨'], ['han', '酣'], ['hang', '夯'], ['hao', '蒿'],
  ['he', '喝'], ['hei', '黑'], ['hen', '痕'], ['heng', '哼'], ['hong', '轰'],
  ['hou', '侯'], ['hu', '乎'], ['hua', '花'], ['huai', '怀'], ['huan', '欢'],
  ['huang', '慌'], ['hui', '灰'], ['hun', '昏'], ['huo', '豁'],
  ['ji', '机'], ['jia', '家'], ['jian', '坚'], ['jiang', '江'], ['jiao', '交'],
  ['jie', '阶'], ['jin', '金'], ['jing', '京'], ['jiong', '窘'], ['jiu', '纠'],
  ['ju', '居'], ['juan', '捐'], ['jue', '撅'], ['jun', '军'],
  ['ka', '咖'], ['kai', '开'], ['kan', '刊'], ['kang', '康'], ['kao', '考'],
  ['ke', '科'], ['ken', '肯'], ['keng', '坑'], ['kong', '空'], ['kou', '抠'],
  ['ku', '枯'], ['kua', '夸'], ['kuai', '快'], ['kuan', '宽'], ['kuang', '框'],
  ['kui', '亏'], ['kun', '昆'], ['kuo', '扩'],
  ['la', '拉'], ['lai', '来'], ['lan', '兰'], ['lang', '郎'], ['lao', '捞'],
  ['le', '勒'], ['lei', '雷'], ['leng', '棱'], ['li', '离'], ['lia', '俩'],
  ['lian', '连'], ['liang', '良'], ['liao', '聊'], ['lie', '列'], ['lin', '林'],
  ['ling', '伶'], ['liu', '流'], ['long', '龙'], ['lou', '楼'], ['lu', '炉'],
  ['lv', '驴'], ['luan', '乱'], ['lue', '略'], ['lun', '轮'], ['luo', '罗'],
  ['ma', '妈'], ['mai', '埋'], ['man', '蛮'], ['mang', '忙'], ['mao', '猫'],
  ['me', '么'], ['mei', '没'], ['men', '门'], ['meng', '萌'], ['mi', '迷'],
  ['mian', '棉'], ['miao', '苗'], ['mie', '灭'], ['min', '民'], ['ming', '名'],
  ['miu', '谬'], ['mo', '摸'], ['mou', '某'], ['mu', '母'],
  ['na', '拿'], ['nai', '奶'], ['nan', '南'], ['nang', '囊'], ['nao', '挠'],
  ['ne', '呢'], ['nei', '内'], ['nen', '嫩'], ['neng', '能'], ['ni', '妮'],
  ['nian', '年'], ['niang', '娘'], ['niao', '鸟'], ['nie', '捏'], ['nin', '您'],
  ['ning', '宁'], ['niu', '牛'], ['nong', '农'], ['nu', '奴'], ['nv', '女'],
  ['nuan', '暖'], ['nue', '虐'], ['nuo', '挪'],
  ['o', '哦'], ['ou', '欧'],
  ['pa', '啪'], ['pai', '拍'], ['pan', '潘'], ['pang', '旁'], ['pao', '抛'],
  ['pei', '呸'], ['pen', '喷'], ['peng', '烹'], ['pi', '批'], ['pian', '偏'],
  ['piao', '飘'], ['pie', '撇'], ['pin', '拼'], ['ping', '乒'], ['po', '坡'],
  ['pou', '剖'], ['pu', '扑'],
  ['qi', '七'], ['qia', '掐'], ['qian', '千'], ['qiang', '枪'], ['qiao', '敲'],
  ['qie', '切'], ['qin', '亲'], ['qing', '青'], ['qiong', '穷'], ['qiu', '秋'],
  ['qu', '区'], ['quan', '圈'], ['que', '缺'], ['qun', '群'],
  ['ran', '然'], ['rang', '让'], ['rao', '绕'], ['re', '热'], ['ren', '人'],
  ['reng', '扔'], ['ri', '日'], ['rong', '容'], ['rou', '肉'], ['ru', '如'],
  ['ruan', '软'], ['rui', '瑞'], ['run', '润'], ['ruo', '若'],
  ['sa', '撒'], ['sai', '腮'], ['san', '三'], ['sang', '桑'], ['sao', '骚'],
  ['se', '色'], ['sen', '森'], ['seng', '僧'], ['sha', '杀'], ['shai', '筛'],
  ['shan', '山'], ['shang', '商'], ['shao', '烧'], ['she', '奢'], ['shei', '谁'],
  ['shen', '身'], ['sheng', '生'], ['shi', '诗'], ['shou', '收'], ['shu', '书'],
  ['shua', '刷'], ['shuai', '衰'], ['shuan', '拴'], ['shuang', '双'], ['shui', '水'],
  ['shun', '顺'], ['shuo', '说'], ['si', '思'], ['song', '松'], ['sou', '搜'],
  ['su', '苏'], ['suan', '酸'], ['sui', '虽'], ['sun', '孙'], ['suo', '缩'],
  ['ta', '他'], ['tai', '胎'], ['tan', '摊'], ['tang', '汤'], ['tao', '涛'],
  ['te', '特'], ['teng', '疼'], ['ti', '梯'], ['tian', '天'], ['tiao', '挑'],
  ['tie', '贴'], ['ting', '听'], ['tong', '通'], ['tou', '偷'], ['tu', '突'],
  ['tuan', '湍'], ['tui', '推'], ['tun', '吞'], ['tuo', '拖'],
  ['wa', '哇'], ['wai', '歪'], ['wan', '弯'], ['wang', '汪'], ['wei', '威'],
  ['wen', '温'], ['weng', '翁'], ['wo', '窝'], ['wu', '乌'],
  ['xi', '西'], ['xia', '瞎'], ['xian', '先'], ['xiang', '乡'], ['xiao', '消'],
  ['xie', '些'], ['xin', '新'], ['xing', '星'], ['xiong', '凶'], ['xiu', '修'],
  ['xu', '虚'], ['xuan', '宣'], ['xue', '薛'], ['xun', '勋'],
  ['ya', '呀'], ['yan', '烟'], ['yang', '央'], ['yao', '腰'], ['ye', '耶'],
  ['yi', '一'], ['yin', '因'], ['ying', '英'], ['yo', '哟'], ['yong', '拥'],
  ['you', '优'], ['yu', '淤'], ['yuan', '冤'], ['yue', '约'], ['yun', '晕'],
  ['za', '匝'], ['zai', '灾'], ['zan', '咱'], ['zang', '赃'], ['zao', '遭'],
  ['ze', '则'], ['zei', '贼'], ['zen', '怎'], ['zeng', '增'], ['zha', '渣'],
  ['zhai', '摘'], ['zhan', '沾'], ['zhang', '张'], ['zhao', '招'], ['zhe', '遮'],
  ['zhei', '这'], ['zhen', '真'], ['zheng', '争'], ['zhi', '之'], ['zhong', '中'],
  ['zhou', '周'], ['zhu', '朱'], ['zhua', '抓'], ['zhuai', '拽'], ['zhuan', '专'],
  ['zhuang', '装'], ['zhui', '追'], ['zhun', '准'], ['zhuo', '桌'], ['zi', '资'],
  ['zong', '宗'], ['zou', '走'], ['zu', '租'], ['zuan', '钻'], ['zui', '嘴'],
  ['zun', '尊'], ['zuo', '作'],
]

// Common polyphonic Hanzi in software/UI/chat titles (primary CLDR reading + alternates).
const POLYPHONE_MAP: Readonly<Record<string, ReadonlyArray<string>>> = {
  重: ['chong', 'zhong'],
  长: ['chang', 'zhang'],
  行: ['xing', 'hang'],
  角: ['jiao', 'jue'],
  调: ['tiao', 'diao'],
  模: ['mo', 'mu'],
  屏: ['ping', 'bing'],
  传: ['chuan', 'zhuan'],
  解: ['jie', 'xie'],
  数: ['shu'],
  查: ['cha'],
  乐: ['le', 'yue'],
  说: ['shuo', 'shui'],
  着: ['zhe', 'zhao', 'zhuo'],
  得: ['de', 'dei'],
  还: ['hai', 'huan'],
  为: ['wei'],
  会: ['hui', 'kuai'],
  切: ['qie'],
  省: ['sheng', 'xing'],
  系: ['xi', 'ji'],
  校: ['xiao', 'jiao'],
  佛: ['fo', 'fu'],
  藏: ['cang', 'zang'],
  差: ['cha', 'chai', 'ci'],
  称: ['cheng', 'chen'],
  度: ['du', 'duo'],
  降: ['jiang', 'xiang'],
  率: ['lv', 'shuai'],
  奇: ['qi', 'ji'],
  强: ['qiang', 'jiang'],
  圈: ['quan', 'juan'],
  舍: ['she'],
  盛: ['sheng', 'cheng'],
  识: ['shi', 'zhi'],
  属: ['shu', 'zhu'],
  单: ['dan', 'shan'],
  都: ['dou', 'du'],
  参: ['can', 'shen', 'cen'],
  卡: ['ka', 'qia'],
  秘: ['mi', 'bi'],
  给: ['gei', 'ji'],
  便: ['bian', 'pian'],
  曾: ['ceng', 'zeng'],
  朝: ['chao', 'zhao'],
  创: ['chuang'],
  弹: ['dan', 'tan'],
  间: ['jian'],
  禁: ['jin'],
  卷: ['juan'],
  落: ['luo', 'la'],
  脉: ['mai', 'mo'],
  宁: ['ning'],
  色: ['se', 'shai'],
  折: ['zhe', 'she'],
  谁: ['shei', 'shui'],
  熟: ['shu'],
  似: ['si', 'shi'],
  宿: ['su', 'xiu'],
  血: ['xue', 'xie'],
  应: ['ying'],
  载: ['zai'],
  择: ['ze', 'zhai'],
  扎: ['zha', 'za'],
  粘: ['zhan', 'nian'],
  转: ['zhuan'],
  钻: ['zuan'],
  心: ['xin'],
  信: ['xin'],
  新: ['xin'],
  兴: ['xing'],
  型: ['xing'],
  形: ['xing'],
  性: ['xing'],
  姓: ['xing'],
  零: ['ling'],
  灵: ['ling'],
  令: ['ling'],
  领: ['ling'],
  另: ['ling'],
  平: ['ping'],
  评: ['ping'],
  瓶: ['ping'],
  凭: ['ping'],
  并: ['bing'],
  冰: ['bing'],
  病: ['bing'],
  丁: ['ding'],
  定: ['ding'],
  订: ['ding'],
  顶: ['ding'],
  听: ['ting'],
  停: ['ting'],
  庭: ['ting'],
  明: ['ming'],
  名: ['ming'],
  命: ['ming'],
  鸣: ['ming'],
  轻: ['qing'],
  清: ['qing'],
  请: ['qing'],
  情: ['qing'],
  晴: ['qing'],
  精: ['jing'],
  经: ['jing'],
  静: ['jing'],
  镜: ['jing'],
  境: ['jing'],
  竞: ['jing'],
  警: ['jing'],
  迎: ['ying'],
  影: ['ying'],
  映: ['ying'],
  硬: ['ying'],
  营: ['ying'],
  赢: ['ying'],
}

let cachedCollator: Intl.Collator | null | undefined
const charSyllableCache = new Map<string, ReadonlyArray<string>>()

function getPinyinCollator(): Intl.Collator | null {
  if (cachedCollator !== undefined) return cachedCollator
  try {
    const collator = new Intl.Collator('zh-CN-u-co-pinyin')
    // Verify the runtime ICU actually provides Mandarin pinyin collation.
    if (
      collator.compare('吖', '匝') < 0 &&
      collator.compare('八', '嚓') < 0 &&
      collator.compare('波', '八') > 0 &&
      collator.compare('波', '嚓') < 0
    ) {
      cachedCollator = collator
      return collator
    }
  } catch {
    // Fall back to static polyphone map only.
  }
  cachedCollator = null
  return null
}

export function hasCjkChars(text: string): boolean {
  return CJK_CHAR_RE.test(text)
}

/** Returns candidate lowercase Mandarin pinyin readings (without tones) for one character. */
export function getCharPinyins(ch: string): ReadonlyArray<string> {
  const cached = charSyllableCache.get(ch)
  if (cached !== undefined) return cached

  const out: string[] = []
  const extra = POLYPHONE_MAP[ch]
  if (extra !== undefined) {
    for (const s of extra) out.push(s)
  }

  if (CJK_CHAR_RE.test(ch)) {
    const collator = getPinyinCollator()
    if (collator !== null && collator.compare(ch, SYLLABLE_BOUNDARIES[0]![1]) >= 0) {
      let lo = 0
      let hi = SYLLABLE_BOUNDARIES.length - 1
      let ans = 0
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (collator.compare(ch, SYLLABLE_BOUNDARIES[mid]![1]) >= 0) {
          ans = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      const primary = SYLLABLE_BOUNDARIES[ans]![0]
      if (!out.includes(primary)) out.unshift(primary)
    }
  }

  charSyllableCache.set(ch, out)
  return out
}

interface TextUnit {
  start: number
  end: number
  /** Lowercase candidate readings for this unit (e.g. `['chong', 'zhong']` or `['p']`). */
  readings: ReadonlyArray<string>
  isBoundary: boolean
  isCjk: boolean
}

const SEPARATORS_RE = /[\s\-_/:.&()[\]{},·]+/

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
      if (readings.length > 0) {
        units.push({
          start: i,
          end: i + 1,
          readings,
          isBoundary: true,
          isCjk: true,
        })
      }
      atBoundary = true
      prevWasLower = false
      continue
    }

    const isUpper = ch >= 'A' && ch <= 'Z'
    const isLower = ch >= 'a' && ch <= 'z'
    const isDigit = ch >= '0' && ch <= '9'
    if (isUpper || isLower || isDigit) {
      units.push({
        start: i,
        end: i + 1,
        readings: [ch.toLowerCase()],
        isBoundary: atBoundary || (isUpper && prevWasLower),
        isCjk: false,
      })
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
  /** `'full'` (syllable sequence), `'initials'` (initial letters), or `'fuzzy'` (subsequence across initials/syllables). */
  mode: 'full' | 'initials' | 'fuzzy'
  /** Lower tier number = higher priority (`1` = prefix/exact initials, `2` = substring/non-prefix initials, `3` = fuzzy). */
  tier: 1 | 2 | 3
  score: number
  spans: SearchHighlightSpan[]
}

function mergeSpans(spans: SearchHighlightSpan[]): SearchHighlightSpan[] {
  if (spans.length === 0) return []
  const sorted = spans.slice().sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: SearchHighlightSpan[] = []
  for (const s of sorted) {
    const prev = merged[merged.length - 1]
    if (prev !== undefined && s.start <= prev.end) {
      if (s.end > prev.end) prev.end = s.end
    } else {
      merged.push({ start: s.start, end: s.end })
    }
  }
  return merged
}

/**
 * Attempts to match an ASCII lowercase query (`>= 2` chars) against CJK text
 * (or mixed CJK + ASCII text) using:
 * 1. Contiguous full-pinyin / mixed-literal prefix or substring (`gongzuoliu` -> `工作流`, `shezhi` -> `设置`)
 * 2. Contiguous CJK/word-initial acronym (`gzl` -> `工作流`, `dkzf` -> `端口转发`, `sz` -> `设置`)
 * 3. Compact fuzzy subsequence over CJK/word initials (`gzlyx` -> `工作流运行`)
 */
export function matchChinesePinyin(text: string, queryLower: string): PinyinMatchResult | null {
  if (queryLower.length < 2 || !/^[a-z0-9]+$/.test(queryLower) || !hasCjkChars(text)) {
    return null
  }
  const units = tokenizeForPinyin(text)
  if (units.length === 0) return null

  // 1. Contiguous syllable/char match starting from any unit (preferring index 0).
  const tryContiguousFrom = (
    unitIdx: number,
    qPos: number,
    depth: number,
  ): SearchHighlightSpan[] | null => {
    if (qPos >= queryLower.length) return []
    if (unitIdx >= units.length || depth > 32) return null
    const unit = units[unitIdx]!
    const remaining = queryLower.slice(qPos)

    for (const reading of unit.readings) {
      if (remaining.startsWith(reading)) {
        const rest = tryContiguousFrom(unitIdx + 1, qPos + reading.length, depth + 1)
        if (rest !== null) return [{ start: unit.start, end: unit.end }, ...rest]
      } else if (reading.startsWith(remaining) && remaining.length >= 1) {
        // Allow partial prefix on the final matched syllable (e.g. `gongz` -> `工作`).
        return [{ start: unit.start, end: unit.end }]
      }
      // Also allow matching the initial letter of a CJK unit inside a mixed query like `wfl` / `gz`
      if (unit.isCjk && remaining.length > 1 && reading[0] === remaining[0]) {
        const rest = tryContiguousFrom(unitIdx + 1, qPos + 1, depth + 1)
        if (rest !== null) return [{ start: unit.start, end: unit.end }, ...rest]
      }
    }
    return null
  }

  for (let startIdx = 0; startIdx < units.length; startIdx += 1) {
    if (!units[startIdx]!.isBoundary && startIdx > 0) continue
    const matched = tryContiguousFrom(startIdx, 0, 0)
    if (matched !== null && matched.some((s, i) => units[startIdx + i]?.isCjk)) {
      const exactFull = startIdx === 0 && matched.length === units.length
      if (startIdx === 0) {
        return {
          mode: 'full',
          tier: 1,
          score: exactFull ? 895 : 865,
          spans: mergeSpans(matched),
        }
      }
      return {
        mode: 'full',
        tier: 2,
        score: 745,
        spans: mergeSpans(matched),
      }
    }
  }

  // 2. Boundary initials match (e.g. `gzl` -> `工作流`, `cmm` -> `重命名`, `hhzl` -> `会话总览`).
  const boundaryUnits = units.filter((u) => u.isBoundary)
  if (boundaryUnits.length >= queryLower.length) {
    const matchInitialsAt = (startIdx: number): SearchHighlightSpan[] | null => {
      if (startIdx + queryLower.length > boundaryUnits.length) return null
      const spans: SearchHighlightSpan[] = []
      for (let i = 0; i < queryLower.length; i += 1) {
        const targetChar = queryLower[i]!
        const u = boundaryUnits[startIdx + i]!
        if (!u.readings.some((r) => r[0] === targetChar)) return null
        spans.push({ start: u.start, end: u.end })
      }
      return spans
    }

    const fromHead = matchInitialsAt(0)
    if (fromHead !== null) {
      return {
        mode: 'initials',
        tier: 1,
        score: boundaryUnits.length === queryLower.length ? 875 : 845,
        spans: mergeSpans(fromHead),
      }
    }

    for (let startIdx = 1; startIdx <= boundaryUnits.length - queryLower.length; startIdx += 1) {
      const sub = matchInitialsAt(startIdx)
      if (sub !== null) {
        return {
          mode: 'initials',
          tier: 2,
          score: 710,
          spans: mergeSpans(sub),
        }
      }
    }
  }

  // 3. Ordered subsequence across boundary initials (Tier 3 fuzzy, compact span).
  if (boundaryUnits.length >= queryLower.length) {
    const matchedIndices: number[] = []
    let cursor = 0
    for (let qi = 0; qi < queryLower.length; qi += 1) {
      const targetChar = queryLower[qi]!
      let found = -1
      for (let bi = cursor; bi < boundaryUnits.length; bi += 1) {
        if (boundaryUnits[bi]!.readings.some((r) => r[0] === targetChar)) {
          found = bi
          break
        }
      }
      if (found === -1) return null
      matchedIndices.push(found)
      cursor = found + 1
    }
    const spanLen = matchedIndices[matchedIndices.length - 1]! - matchedIndices[0]! + 1
    if (spanLen <= queryLower.length * 2 + 2) {
      const spans = matchedIndices.map((bi) => ({
        start: boundaryUnits[bi]!.start,
        end: boundaryUnits[bi]!.end,
      }))
      return {
        mode: 'fuzzy',
        tier: 3,
        score: Math.max(410, 500 - (spanLen - queryLower.length) * 12),
        spans: mergeSpans(spans),
      }
    }
  }

  return null
}

/** Finds UTF-16 highlight spans on `text` for a multi-token or single-token query, including Pinyin & initials. */
export function findPinyinHighlightSpans(text: string, tokens: ReadonlyArray<string>): SearchHighlightSpan[] {
  if (text === '' || tokens.length === 0 || !hasCjkChars(text)) return []
  const spans: SearchHighlightSpan[] = []
  for (const tok of tokens) {
    const clean = tok.toLowerCase()
    if (clean.length < 2 || !/^[a-z0-9]+$/.test(clean)) continue
    const match = matchChinesePinyin(text, clean)
    if (match !== null) spans.push(...match.spans)
  }
  return mergeSpans(spans)
}
