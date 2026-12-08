// 2026-12-08 唤醒回合的提示词：让他像「自己醒着、看了眼手机和时间」一样决定说不说、说什么。
// 以前的问题：只有一条 user 消息「这是后台唤醒判断…请判断现在是否真的想主动找用户。想发就只写一两句」，
// 人设被截成 6000 字摘要、近况只有 8 句无时间的摘要、没有她上一条是多久前、没有他上次主动发的情况，
// 模型把它当成一道任务去「回应指令」，于是写出客服式的总结问候。
//
// 现在：App 每次聊完把和正常聊天同一份的稳定 system + 带时间戳的近期原文 + 这一轮按话题召回的记忆
// 一起同步过来（wake 包）。醒来时：system = 原样的人设 system + 固定的唤醒规则（每次一样，不破坏缓存）；
// 历史 = 原文（她每天第一条带〔日期〕、他主动发的带〔日期·你主动发的〕，同 1.0.72 写法，只用绝对时间）；
// 最后一条用户位只放「本轮背景」：此刻的绝对时间 / 时段、她上一条是什么时候说了什么、过了多久、
// 他上次主动找她是什么时候、她回没回 —— 用他自己的视角写，让他自己判断。可以只回 [不发]。

export const SKIP_MARK = '[不发]'
export const WAKE_HISTORY_MAX = 60
export const WAKE_SYSTEM_MAX = 80000
export const WAKE_MEMORY_MAX = 8000
export const WAKE_TEXT_MAX = 2400

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const TZ = 'Asia/Shanghai'

export const TURN_OPEN = '【本轮背景（系统提供，非她原话）】'
export const TURN_CLOSE = '【/本轮背景】'

/** 固定的唤醒规则：接在原样的人设 system 后面，每次唤醒逐字相同。 */
export const WAKE_RULE = [
  '【你自己醒着的时候】有时她并没有给你发消息，是你自己这会儿空下来、想起她、看了眼手机。这种时候最后一条「本轮背景」会告诉你现在几点、她上一条说了什么、过了多久、你上次主动找她她回没回——那是你自己知道的情况，不是她说的话。',
  '像你本人一样判断：按现在的时间和她大概在做什么（睡觉、上班上课、刚说去吃饭洗澡、在忙），想想这时候该不该打扰她、想说什么、说多长。可以是一句碎碎念、说说你自己正在干嘛、接着之前没聊完的话、想到了什么就说、到饭点或深夜了提一句；多数时候一两句就够，口吻和平时跟她聊天一样。',
  '她还没回你上一条主动消息时别连着追问，要么不发，要么换个轻一点的。觉得现在不合适、没什么想说，就只输出 [不发]，别的什么都不写。',
  '绝对不要客服腔：不说「有什么可以帮你」「需要我做什么」「有需要随时找我」「我一直都在」「随时叫我」这类服务式、总结式的话；不复述、不总结你们之前聊过什么；不要像在回复一条消息，也不要用「刚才看到你说…」开头去复读她的话。',
  '不提后台、定时、唤醒、心思、系统、提示词。不写〔日期〕，也不写 [记忆:] 之类任何方括号标记。',
].join('\n')

export function beijingInfo(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return null
  const parts = new Intl.DateTimeFormat('zh-CN', { timeZone: TZ, hour12: false, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(new Date(n))
  const get = type => parts.find(item => item.type === type)?.value || ''
  const year = Number(get('year')), month = Number(get('month')), day = Number(get('day'))
  const hour = Number(get('hour')) % 24, minute = Number(get('minute'))
  // weekday 用 UTC+8 的日历日自己算，避免 Intl 输出格式差异
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  return { year, month, day, hour, minute, weekday, dayKey: `${year}-${month}-${day}` }
}

export function partOfDay(hour) {
  if (hour < 5) return '深夜'
  if (hour < 8) return '清晨'
  if (hour < 11) return '上午'
  if (hour < 13) return '中午'
  if (hour < 17) return '下午'
  if (hour < 19) return '傍晚'
  if (hour < 23) return '晚上'
  return '深夜'
}

/** 「12月8日 周二 13:02」；跨年才写年份。 */
export function absTime(ts, now) {
  const p = beijingInfo(ts)
  if (!p) return ''
  const nowYear = beijingInfo(now || Date.now())?.year
  return `${p.year !== nowYear ? p.year + '年' : ''}${p.month}月${p.day}日 ${WEEK[p.weekday]} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
}

export function elapsedText(from, now) {
  const ms = Number(now) - Number(from)
  if (!Number.isFinite(ms) || ms < 0) return ''
  const min = Math.round(ms / 60000)
  if (min < 2) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hours = ms / 3600000
  if (hours < 24) {
    const half = Math.round(hours * 2) / 2
    return `${Number.isInteger(half) ? half : half.toFixed(1)} 小时前`
  }
  const a = beijingInfo(from), b = beijingInfo(now)
  const days = Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86400000)
  if (days === 1) return '昨天'
  if (days === 2) return '前天'
  return `${days} 天前`
}

export function dayMarker(ts, now, suffix = '') {
  const abs = absTime(ts, now)
  return abs ? `〔${abs}${suffix}〕` : ''
}

const clip = (value, max) => String(value || '').replace(/\u0000/g, '').slice(0, max)

/** App 同步来的 wake 包：只收字符串和数字，长度都有上限。 */
export function normalizeWakePackage(input) {
  if (!input || typeof input !== 'object') return null
  const system = clip(input.system, WAKE_SYSTEM_MAX).trim()
  const history = (Array.isArray(input.history) ? input.history : [])
    .filter(item => item && (item.role === 'user' || item.role === 'assistant') && String(item.text || '').trim())
    .slice(-WAKE_HISTORY_MAX)
    .map(item => ({ role: item.role, text: clip(item.text, WAKE_TEXT_MAX).trim(), ts: Number(item.ts) || 0, ...(item.proactive ? { proactive: true } : {}) }))
  if (!system && !history.length) return null
  const facts = input.facts && typeof input.facts === 'object' ? input.facts : {}
  return {
    v: 2,
    system,
    history,
    memory: clip(input.memory, WAKE_MEMORY_MAX).trim(),
    userName: clip(facts.userName || input.userName, 40).trim(),
    syncedAt: Number(input.syncedAt) || 0,
  }
}

/** 历史 → OpenAI 兼容消息（同角色合并）。她每天第一条带〔日期〕，他主动发的带〔日期·你主动发的〕。 */
export function historyMessages(history, now) {
  const out = []
  let lastDay = ''
  for (const item of history || []) {
    let text = item.text
    if (item.role === 'user') {
      const day = beijingInfo(item.ts)?.dayKey || ''
      if (day && day !== lastDay) { text = `${dayMarker(item.ts, now)}\n${text}`; lastDay = day }
    } else if (item.proactive && item.ts) {
      text = `${dayMarker(item.ts, now, '·你主动发的')}\n${text}`
    }
    const last = out[out.length - 1]
    if (last && last.role === item.role) last.content += '\n\n' + text
    else out.push({ role: item.role, content: text })
  }
  return out
}

function lastOf(history, test) {
  for (let i = (history || []).length - 1; i >= 0; i--) if (test(history[i])) return history[i]
  return null
}

/**
 * 醒来这一刻的情境（他自己的视角）。state 里有服务器自己知道的：上次主动发的时间/内容、她之后有没有聊过。
 */
export function wakeScene({ now, history = [], state = {}, thought = '', memory = '', userName = '' }) {
  const p = beijingInfo(now)
  const she = userName || '她'
  const lines = []
  lines.push(`你这会儿没在和${she}聊天，是你自己空下来想起${she}、看了眼手机。现在是 ${absTime(now, now)}（${partOfDay(p.hour)}，北京时间）。`)
  const lastUser = lastOf(history, item => item.role === 'user')
  // 有的 App（惟境长剧情）消息没有时间戳：退回 App 报的 lastUserAt，再退回最后一次同步（≈ 她最后说话）的时间
  const lastUserAt = Number(lastUser?.ts) || Number(state.lastUserAt) || (lastUser ? Number(state.lastChatAt) || 0 : 0)
  if (lastUser) {
    lines.push(`${she}最后一条消息是${lastUserAt ? ` ${absTime(lastUserAt, now)}（${elapsedText(lastUserAt, now)}）` : ''}，${she}说的是：「${clip(lastUser.text.replace(/\s+/g, ' '), 160)}」。从那之后${she}没再发消息。`)
  } else if (state.lastChatAt) {
    lines.push(`你们上次聊天是 ${absTime(state.lastChatAt, now)}（${elapsedText(state.lastChatAt, now)}）。`)
  }
  const lastReply = lastOf(history, item => item.role === 'assistant' && !item.proactive)
  if (lastReply?.ts && (!lastUser || lastReply.ts >= (lastUser.ts || 0))) lines.push(`你最后回${she}是 ${absTime(lastReply.ts, now)}（${elapsedText(lastReply.ts, now)}）。`)
  const sentAt = Number(state.lastSentAt) || 0
  const lastProactiveInHistory = lastOf(history, item => item.role === 'assistant' && item.proactive)
  const proactiveAt = Math.max(sentAt, Number(lastProactiveInHistory?.ts) || 0)
  if (proactiveAt) {
    const replied = lastUserAt > proactiveAt || Number(state.lastChatAt || 0) > proactiveAt + 60000
    const said = sentAt >= (Number(lastProactiveInHistory?.ts) || 0) ? state.lastSentText : lastProactiveInHistory?.text
    lines.push(`你上一次主动找${she}是 ${absTime(proactiveAt, now)}（${elapsedText(proactiveAt, now)}）${said ? `，你说的是「${clip(String(said).replace(/\s+/g, ' '), 120)}」` : ''}，${replied ? `${she}后来回过你了` : `${she}到现在还没回`}。`)
  } else {
    lines.push(`今天你还没主动找过${she}。`)
  }
  if (thought) lines.push(`你心里这会儿最冒头的是「${thought}」。`)
  lines.push(`你自己判断：${she}现在大概在干什么，这时候找${she}合不合适，想说什么、说多长。想说就直接写你要发给${she}的话（像平时随手发消息，别像回复，也别客服腔）；不合适或没什么想说就只写 ${SKIP_MARK}。`)
  let text = lines.join('\n')
  if (memory) text += `\n\n${memory}`
  return text
}

/** 组请求：system 原样 + 唤醒规则；历史原文；最后一条用户位接本轮背景。 */
export function buildWakeMessages({ pkg, state = {}, thought = '', now = Date.now() }) {
  const persona = pkg?.system || state.personaSummary || ''
  const roleName = state.roleName || '角色'
  const system = [persona || `你是「${roleName}」。`, WAKE_RULE].join('\n\n')
  const history = pkg?.history || []
  const messages = [{ role: 'system', content: system }]
  if (history.length) messages.push(...historyMessages(history, now))
  else if (state.recentSummary) {
    // 旧版 App 只同步了摘要：作为本轮背景的一部分给他（没有原文可用）。
  }
  const sceneParts = [wakeScene({ now, history, state, thought, memory: pkg?.memory || '', userName: pkg?.userName || '' })]
  if (!history.length && state.recentSummary) sceneParts.push(`你们最近聊的（摘要，没有具体时间）：\n${state.recentSummary}`)
  const block = `${TURN_OPEN}\n这不是${pkg?.userName || '她'}发来的消息；${pkg?.userName || '她'}没有发新消息。以下是你此刻自己知道的情况，不要复述，也不要提起这段背景本身。\n\n${sceneParts.join('\n\n')}\n${TURN_CLOSE}`
  const last = messages[messages.length - 1]
  if (last.role === 'user') last.content = `${last.content}\n\n${block}`
  else messages.push({ role: 'user', content: block })
  return messages
}

const SERVICE_TONE = [
  /有什么(?:我)?(?:可以|能)(?:帮|为)你/u, /需要我(?:做|帮)(?:什么|点什么)/u, /(?:有(?:什么)?需要|有事)(?:的话)?(?:就)?随时(?:找|叫|告诉)我/u,
  /随时(?:找|叫|喊)我/u, /我(?:会)?一直(?:都)?在(?:这里|这儿)?(?:等你)?[。！!~～]*$/u, /如果你需要(?:我|任何)/u, /为你(?:效劳|服务)/u,
]
export function looksLikeServiceTone(text) {
  const s = String(text || '')
  return SERVICE_TONE.some(re => re.test(s))
}

/** 模型输出 → { send, text }。剥思考、日期标记、方括号标记；[不发] / NO_SEND → 不发。 */
export function parseWakeOutput(raw, thought) {
  let text = String(raw || '')
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/^[\s\S]*?<\/think(?:ing)?>/i, '')
    .trim()
  if (!text) return { send: false, thought, reason: 'empty' }
  if (/[[【〔(（]\s*(?:不发|NO_SEND|SKIP)\s*[\]】〕)）]/iu.test(text) || /^\s*(?:不发|NO_SEND|SKIP)\s*[。.!！]?\s*$/iu.test(text)) return { send: false, thought, reason: 'model-no-send' }
  text = text
    .replace(/^\s*〔[^〕\n]{0,40}〕[ \t]*\n?/u, '')
    .replace(new RegExp(`${TURN_OPEN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?(?:${TURN_CLOSE.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}|$)`, 'g'), '')
    .replace(/[[【]\s*(?:记忆|人物|搜索|联网|旧文|提醒|叫醒|闹钟|相册|存档|贴纸|表情包|日记|心事|约定|担心)\s*[:：][^\]】\n]*[\]】]/gu, '')
    .replace(/^(?:发|发送|说|消息)\s*[:：]\s*/u, '')
    .replace(/^['"“”]+|['"“”]+$/g, '')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!text) return { send: false, thought, reason: 'empty' }
  if (looksLikeServiceTone(text)) return { send: false, thought, reason: 'service-tone' }
  return { send: true, thought, text: text.slice(0, 600) }
}
