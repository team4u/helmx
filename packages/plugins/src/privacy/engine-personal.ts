import { isIP } from 'node:net'

type PersonalKind = 'EMAIL' | 'PHONE' | 'ID_CARD' | 'IP'

const EMAIL = /(?<![\w.%+@-])[\w%+-]{1,64}(?:\.[\w%+-]{1,64}){0,63}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,63}(?![\w@-]|\.[\w.-])/gi
const CN_PHONE = /(?<![\w.+-])(?:(?:\+86|0086)[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?![\w-]|\.\d|[ -]\d)/g
const LABELED_PHONE = /(?<![\w-])(?:phone(?:[ _-]?number)?|mobile(?:[ _-]?number)?|tel(?:ephone)?|手机号(?:码)?|手机|联系电话|电话号码)["']?[ \t]*[:=：][ \t]*["']?(\+(?:\d[ ().-]{0,3}){7,14}\d)(?![\w-]|[ ().-]{1,3}\d)/gi
const ID_CARD = /(?<![\w-])(?:\d{17}[\dXx]|\d{15})(?![\w-]|\.\d)/g
const IPV4 = /(?<![\w.-])(?:\d{1,3}\.){3}\d{1,3}(?![\w-]|\.[\w.])/g
const IPV6 = /(?<![\w:.])(?:[0-9a-f]{0,4}:){2,7}(?:[0-9a-f]{1,4}(?:\.\d{1,3}){3}|[0-9a-f]{0,4})(?![\w:]|\.[\w.])/gi
const NON_PERSONAL_LABEL = /(?:\b(?:order|trace|request|job|task|build|ticket|transaction|tracking|sku|version|timestamp)(?:[-_ ]?(?:id|no|number))?|订单(?:号|编号)|工单(?:号|编号)|流水(?:号|编号)|单号)["']?[ \t]*[:=#：]?[ \t]*["']?$/i
const ID_LABEL = /(?:\b(?:id[-_ ]?card(?:[-_ ]?(?:number|no))?|national[-_ ]?id)|身份证(?:号码?|编号)?|证件(?:号码?|编号)?)["']?[ \t]*[:=：]?[ \t]*["']?$/i
const PROVINCE = /^(?:1[1-5]|2[1-3]|3[1-7]|4[1-6]|5[0-4]|6[1-5]|71|8[12])/
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
const ID_CHECKS = '10X98765432'

function validId(value: string): boolean {
  const modern = value.length === 18
  const sequence = modern ? value.slice(-4, -1) : value.slice(-3)
  if (!PROVINCE.test(value) || value.slice(2, 6) === '0000' || sequence === '000') return false
  const birth = modern ? value.slice(6, 14) : `19${value.slice(6, 12)}`
  const year = Number(birth.slice(0, 4))
  const month = Number(birth.slice(4, 6))
  const day = Number(birth.slice(6, 8))
  const date = new Date(Date.UTC(year, month - 1, day))
  if (year < 1800 || year > new Date().getUTCFullYear() || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) return false
  if (!modern) return true
  const sum = ID_WEIGHTS.reduce((total, weight, index) => total + Number(value[index]) * weight, 0)
  return ID_CHECKS[sum % 11] === value.at(-1)?.toUpperCase()
}

export function scanPersonal(
  text: string,
  enabled: (kind: PersonalKind) => boolean,
  add: (start: number, end: number, kind: PersonalKind) => void,
): void {
  const before = (start: number) => text.slice(Math.max(0, start - 64), start)
  if (enabled('EMAIL')) {
    for (const match of text.matchAll(EMAIL)) {
      const at = match[0].indexOf('@')
      if (at <= 64 && match[0].length <= 254) add(match.index, match.index + match[0].length, 'EMAIL')
    }
  }
  if (enabled('PHONE')) {
    for (const match of text.matchAll(CN_PHONE)) {
      if (!NON_PERSONAL_LABEL.test(before(match.index))) add(match.index, match.index + match[0].length, 'PHONE')
    }
    for (const match of text.matchAll(LABELED_PHONE)) {
      const end = match.index + match[0].length
      add(end - match[1]!.length, end, 'PHONE')
    }
  }
  if (enabled('ID_CARD')) {
    for (const match of text.matchAll(ID_CARD)) {
      const context = before(match.index)
      if (NON_PERSONAL_LABEL.test(context) || (match[0].length === 15 && !ID_LABEL.test(context))) continue
      if (validId(match[0])) add(match.index, match.index + match[0].length, 'ID_CARD')
    }
  }
  if (enabled('IP')) {
    for (const expression of [IPV4, IPV6]) {
      for (const match of text.matchAll(expression)) {
        const end = match.index + match[0].length
        const context = before(match.index)
        if (match[0] === '::' && text[match.index - 1] !== '[' && !/\bip(?:v6)?["']?\s*[:=]\s*["']?$/i.test(context)) continue
        if (isIP(match[0]) && !NON_PERSONAL_LABEL.test(context)) add(match.index, end, 'IP')
      }
    }
  }
}
