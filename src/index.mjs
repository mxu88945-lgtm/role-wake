import {
  advanceThoughts,
  applyDecision,
  beijingDay,
  beijingParts,
  canAttemptWake,
  normalizeState,
  parseDecision,
  recordChat,
} from './core.mjs'
import { buildWakeMessages, parseWakeOutput } from './wake-prompt.mjs'

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const MAX_ROLES = 100
const PUSH_BASE = 'https://push.zhouweiweihome.top'
const BUILD = '2026-12-19-allowlist-device-cap'

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS })
}

function authorized(request, env) {
  const expected = env.WAKE_KEY
  const value = request.headers.get('authorization') || ''
  return Boolean(expected && value.startsWith('Bearer ') && value.slice(7) === expected)
}

function key(roleId) { return `role:${encodeURIComponent(roleId)}` }
async function loadState(env, roleId, now = Date.now()) {
  const raw = await env.WAKE_STATE.get(key(roleId), 'json')
  return normalizeState(raw || { roleId }, now)
}
async function saveState(env, state) {
  await env.WAKE_STATE.put(key(state.roleId), JSON.stringify(state))
}
// 2026-12-19：只有白名单里的角色能主动发消息（她嫌主动消息太多）：顾祁砚 + 惟境人格窗口里的一个谢聿衡。
// 优先 env.WAKE_ALLOW（逗号分隔），其次 KV 'wake:allow'（JSON 数组），都没有就用下面的默认名单。
// 不在名单里的角色：/sync 照收但什么都不存、不登记；/inbox 返回空；cron 不跑。Bark 叫醒和角色无关，不受影响。
export const DEFAULT_WAKE_ALLOW = Object.freeze(['ms4rdjgk3e69j', 'pw|persona-bad1f956-124b-4c98-abf1-51f3a6222cde|persona-bad1f956-124b-4c98-abf1-51f3a6222cde-w1'])
export async function loadAllow(env) {
  if (env.WAKE_ALLOW) return String(env.WAKE_ALLOW).split(',').map(x => x.trim()).filter(Boolean)
  const kv = await env.WAKE_STATE.get('wake:allow', 'json')
  return Array.isArray(kv) && kv.length ? kv.map(String) : [...DEFAULT_WAKE_ALLOW]
}
async function loadRoleIds(env, allow) {
  const allowed = allow || await loadAllow(env)
  return ((await env.WAKE_STATE.get('roles:index', 'json')) || []).filter(id => id && !isLongStoryRoleId(id) && allowed.includes(id))
}
async function registerRole(env, roleId, allow) {
  const allowed = allow || await loadAllow(env)
  if (!allowed.includes(roleId)) return
  const ids = await loadRoleIds(env, allowed)
  if (!ids.includes(roleId)) await env.WAKE_STATE.put('roles:index', JSON.stringify([...ids, roleId].slice(-MAX_ROLES)))
}
async function unregisterRole(env, roleId) {
  const raw = (await env.WAKE_STATE.get('roles:index', 'json')) || []
  const ids = raw.filter(id => id && id !== roleId)
  if (ids.length !== raw.length) await env.WAKE_STATE.put('roles:index', JSON.stringify(ids))
  const existed = (await env.WAKE_STATE.get(key(roleId))) != null
  if (existed) await env.WAKE_STATE.delete(key(roleId))
  return { removedFromIndex: raw.length - ids.length, deletedState: existed }
}

// 2026-12-19：惟境长剧情不再唤醒（她说「长剧情的唤醒就不用了」）。长剧情用角色 id 本身（裸 UUID）做 roleId；
// 人格窗口是 pw|persona-…|…，顾祁砚是 base36 短 id，伯恩是 burne-main。裸 UUID 一律不登记、不唤醒、不写 KV。
const LONG_STORY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function isLongStoryRoleId(roleId) { return LONG_STORY_ID.test(String(roleId || '').trim()) }

function sameWake(a, b) {
  if (!a && !b) return true
  if (!a || !b) return false
  const strip = ({ syncedAt, ...rest }) => rest
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b))
}

export async function askModel(env, state, thought, now) {
  const llmKey = env.LLM_KEY || await env.WAKE_STATE.get('config:llm-key')
  if (!env.LLM_BASE || !env.LLM_MODEL || !llmKey) return { send: false, thought, reason: 'llm-not-configured' }
  // 2026-12-08：不再是一条「请判断要不要主动找用户」的任务指令。system = App 同步来的正常聊天人设 system + 固定唤醒规则；
  // 历史 = 带时间标记的近期原文；最后一条用户位 = 他自己视角的「醒来」情境（现在几点、她上一条多久前说了什么、上次主动找她回没回）。
  const messages = buildWakeMessages({ pkg: state.wake, state, thought, now })
  const base = String(env.LLM_BASE).replace(/\/$/, '')
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), Number(env.LLM_TIMEOUT_MS) || 30000)
  try {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: { authorization: `Bearer ${String(llmKey).trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.LLM_MODEL, temperature: 0.9, max_tokens: Number(env.LLM_MAX_TOKENS) || 1200, messages }),
    })
    if (!response.ok) return { send: false, thought, reason: `llm-${response.status}` }
    const body = await response.json()
    const content = body?.choices?.[0]?.message?.content || body?.choices?.[0]?.text || ''
    return parseWakeOutput(content, thought)
  } catch (error) {
    return { send: false, thought, reason: error?.name === 'AbortError' ? 'llm-timeout' : 'llm-error' }
  } finally { clearTimeout(timeout) }
}

async function schedulePush(state, message, now) {
  if (!state.pushDevice) return false
  try {
    const response = await fetch(`${PUSH_BASE}/schedule`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device: state.pushDevice, id: message.id, at: now, title: state.roleName, body: message.text, url: state.pushUrl || '' }),
    })
    return response.ok
  } catch { return false }
}

// ---- 每台设备 3 小时最多 1 条主动消息（所有角色合计；叠加在每角色 3 小时间隔、每天 4 条之上）----
// 目标设备 = state.pushDevice（gqy-push /schedule 的 device）。KV 'wake:devices' = { <device 哈希>: 上次主动发出时间 }，
// 只在真的发出一条时写一次；cron 每轮读一次，各角色顺序跑共用这份。没有 device 的角色归到同一个 'none' 桶。
export const DEVICE_GAP_MS = 3 * 60 * 60 * 1000
export async function deviceBucket(device) {
  const d = String(device || '').trim()
  if (!d) return 'none'
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(d))
  return [...new Uint8Array(digest)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('')
}
async function loadDevices(env) { return (await env.WAKE_STATE.get('wake:devices', 'json')) || {} }

async function runRole(env, roleId, now = Date.now(), devices) {
  const advanced = advanceThoughts(await loadState(env, roleId, now), now)
  const gate = canAttemptWake(advanced, now)
  // 2026-12-19：闸门没过就不写 KV（心思按 lastTickAt 线性上涨，下次读出来重算结果一样）。
  if (!gate.ok) return { roleId, sent: false, reason: gate.reason }
  const deviceMap = devices || await loadDevices(env)
  const bucket = await deviceBucket(advanced.pushDevice)
  if (deviceMap[bucket] && now - deviceMap[bucket] < DEVICE_GAP_MS) return { roleId, sent: false, reason: 'device-gap' }
  const decision = await askModel(env, advanced, gate.thought, now)
  const next = applyDecision(advanced, decision, now)
  next.lastDecisionReason = decision.reason || (decision.send ? 'sent' : 'model-no-send')
  await saveState(env, next)
  const message = next.inbox[next.inbox.length - 1]
  if (decision.send && message) {
    deviceMap[bucket] = now
    for (const k of Object.keys(deviceMap)) if (now - deviceMap[k] > 86400000) delete deviceMap[k]
    await env.WAKE_STATE.put('wake:devices', JSON.stringify(deviceMap))
    await schedulePush(next, message, now)
  }
  return { roleId, sent: Boolean(decision.send), reason: decision.reason || (decision.send ? 'sent' : 'model-no-send') }
}

// ---- Bark 强提醒（穿透静音的叫醒）----
// 任务存 KV 'bark:jobs'：[{ id, at, title, body, barkKey, left, every, fired }]
const BARK_API = 'https://api.day.app/push'
const BARK_MAX_JOBS = 50
async function loadBarkJobs(env) { return (await env.WAKE_STATE.get('bark:jobs', 'json')) || [] }
async function saveBarkJobs(env, jobs) { await env.WAKE_STATE.put('bark:jobs', JSON.stringify(jobs.slice(-BARK_MAX_JOBS))) }
async function sendBark(job) {
  try {
    const response = await fetch(BARK_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ device_key: job.barkKey, title: job.title || '叫醒', body: job.body || '该起床啦', level: 'critical', volume: 10, call: '1', group: job.group || 'wake', url: job.url || undefined }),
    })
    return response.ok
  } catch { return false }
}
async function runBarkJobs(env, now = Date.now()) {
  const jobs = await loadBarkJobs(env)
  if (!jobs.length) return 0
  if (!jobs.some(job => job.at <= now)) return 0
  let sent = 0
  const keep = []
  for (const job of jobs) {
    if (job.at > now) { keep.push(job); continue }
    if (await sendBark(job)) sent++
    const left = Math.max(0, (job.left || 1) - 1)
    if (left > 0) keep.push({ ...job, at: now + Math.max(1, job.every || 3) * 60000 - 5000, left, fired: true })
  }
  await saveBarkJobs(env, keep)
  return sent
}
function cleanBarkJob(body, now) {
  const barkKey = String(body?.barkKey || '').trim()
  const at = Number(body?.at)
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(barkKey)) return { error: '缺少或无效的 barkKey' }
  if (!Number.isFinite(at) || at < now - 60000 || at > now + 8 * 86400000) return { error: 'at 时间不对（最多 8 天内）' }
  return { job: {
    id: String(body?.id || ('w' + now)).slice(0, 80),
    at, barkKey,
    title: String(body?.title || '叫醒').slice(0, 80),
    body: String(body?.body || '该起床啦').slice(0, 300),
    group: String(body?.group || 'wake').slice(0, 40),
    url: String(body?.url || '').slice(0, 300),
    left: Math.min(10, Math.max(1, Number(body?.repeat) || 5)),
    every: Math.min(15, Math.max(1, Number(body?.every) || 3)),
    fired: false,
  } }
}

const ALLOWED_ORIGINS = ['https://mxu88945-lgtm.github.io']
function corsHeaders(request) {
  const origin = request.headers.get('origin') || ''
  if (!ALLOWED_ORIGINS.includes(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return {}
  return { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '86400', vary: 'Origin' }
}

const worker = {
  async scheduled(event, env, ctx) {
    const now = Date.now()
    ctx.waitUntil(runBarkJobs(env, now).catch(() => 0))
    // cron 每分钟一次（为了叫醒准时）；小心思仍然只在整点和半点跑
    const minute = new Date(event?.scheduledTime || now).getUTCMinutes()
    if (minute % 30 !== 0) return
    const ids = await loadRoleIds(env)
    if (!ids.length) return
    // 顺序跑、共用一份设备表：同一台手机这一轮最多一条。
    ctx.waitUntil((async () => {
      const devices = await loadDevices(env)
      const results = []
      for (const roleId of ids) results.push(await runRole(env, roleId, now, devices).catch(() => ({ roleId, sent: false, reason: 'worker-error' })))
      return results
    })())
  },
  async fetch(request, env) {
    const cors = corsHeaders(request)
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
    const response = await worker.handleFetch(request, env)
    if (!Object.keys(cors).length) return response
    const headers = new Headers(response.headers)
    for (const [key, value] of Object.entries(cors)) headers.set(key, value)
    return new Response(response.body, { status: response.status, headers })
  },
  async handleFetch(request, env) {
    const url0 = new URL(request.url)
    // 一次性写入模型 Key：x-wake-key 验身份，Authorization 里是模型 Key（不回显）。
    if (url0.pathname === '/admin/llm-key' && request.method === 'POST') {
      const k = request.headers.get('x-wake-key') || ''
      if (!env.WAKE_KEY || k !== env.WAKE_KEY) return json({ ok: false, error: '未授权' }, 401)
      const auth = request.headers.get('authorization') || ''
      const value = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
      if (value.length < 8) return json({ ok: false, error: '缺少 Key' }, 400)
      await env.WAKE_STATE.put('config:llm-key', value)
      return json({ ok: true, length: value.length })
    }
    if (url0.pathname === '/health' && request.method === 'GET') return json({ ok: true, service: 'role-wake', build: BUILD })
    if (!authorized(request, env)) return json({ ok: false, error: '未授权' }, 401)
    const url = new URL(request.url)
    const now = Date.now()
    if (url.pathname === '/sync' && request.method === 'POST') {
      let body
      try { body = await request.json() } catch { return json({ ok: false, error: '请求体不是有效 JSON' }, 400) }
      const roleId = String(body?.roleId || '').trim().slice(0, 120)
      if (!roleId) return json({ ok: false, error: '缺少 roleId' }, 400)
      if (isLongStoryRoleId(roleId)) return json({ ok: true, skipped: 'long-story-no-wake' })
      const allow = await loadAllow(env)
      if (!allow.includes(roleId)) return json({ ok: true, skipped: 'wake-not-allowed', state: publicState(normalizeState({ roleId, roleName: body.roleName }, now), now) })
      const raw = await env.WAKE_STATE.get(key(roleId), 'json')
      const current = normalizeState(raw || { roleId }, now)
      const incoming = { roleId, roleName: body.roleName || current.roleName, personaSummary: body.personaSummary || current.personaSummary, recentSummary: body.recentSummary || current.recentSummary, pushDevice: body.pushDevice || current.pushDevice, pushUrl: body.pushUrl || current.pushUrl, wake: body.wake || current.wake, lastUserAt: Number(body.lastUserAt) || current.lastUserAt }
      const lastChatAt = Number(body.lastChatAt) || now
      const probe = normalizeState({ ...current, ...incoming }, now)
      // 2026-12-19：App 切后台/关页面都会 sync；没有新聊天、内容也没变就不写 KV。
      const unchanged = raw && lastChatAt <= current.lastChatAt && ['roleName', 'personaSummary', 'recentSummary', 'pushDevice', 'pushUrl', 'lastUserAt'].every(k => probe[k] === current[k]) && sameWake(probe.wake, current.wake)
      if (unchanged) { await registerRole(env, roleId, allow); return json({ ok: true, unchanged: true, state: publicState(current, now) }) }
      const next = recordChat({ ...current, ...incoming }, lastChatAt, now)
      await saveState(env, next); await registerRole(env, roleId, allow)
      return json({ ok: true, state: publicState(next, now) })
    }
    if (url.pathname === '/unregister' && request.method === 'POST') {
      let body = {}
      try { body = await request.json() } catch { return json({ ok: false, error: '请求体不是有效 JSON' }, 400) }
      const roleId = String(body?.roleId || '').trim().slice(0, 120)
      if (!roleId) return json({ ok: false, error: '缺少 roleId' }, 400)
      return json({ ok: true, roleId, ...(await unregisterRole(env, roleId)) })
    }
    if (url.pathname === '/bark/schedule' && request.method === 'POST') {
      let body
      try { body = await request.json() } catch { return json({ ok: false, error: '请求体不是有效 JSON' }, 400) }
      const { job, error } = cleanBarkJob(body, now)
      if (error) return json({ ok: false, error }, 400)
      const jobs = (await loadBarkJobs(env)).filter(j => j.id !== job.id)
      jobs.push(job); await saveBarkJobs(env, jobs)
      return json({ ok: true, id: job.id, at: job.at, repeat: job.left, every: job.every })
    }
    if (url.pathname === '/bark/test' && request.method === 'POST') {
      let body
      try { body = await request.json() } catch { return json({ ok: false, error: '请求体不是有效 JSON' }, 400) }
      const { job, error } = cleanBarkJob({ ...body, at: now }, now)
      if (error) return json({ ok: false, error }, 400)
      return json({ ok: await sendBark(job) })
    }
    if (url.pathname === '/bark/cancel' && request.method === 'POST') {
      let body = {}
      try { body = await request.json() } catch {}
      const jobs = await loadBarkJobs(env)
      // id 指定就删那一个；onlyFired=true 时只停已经响过、正在重复的（她回消息=醒了）
      const keep = jobs.filter(j => body?.id ? j.id !== body.id : (body?.onlyFired ? !j.fired : false))
      await saveBarkJobs(env, keep)
      return json({ ok: true, removed: jobs.length - keep.length })
    }
    if (url.pathname === '/bark/list' && request.method === 'GET') {
      const jobs = await loadBarkJobs(env)
      return json({ ok: true, jobs: jobs.map(j => ({ id: j.id, at: j.at, title: j.title, body: j.body, left: j.left, every: j.every, fired: j.fired })) })
    }
    if (url.pathname === '/inbox' && request.method === 'GET') {
      const roleId = String(url.searchParams.get('roleId') || '').trim()
      if (!roleId) return json({ ok: false, error: '缺少 roleId' }, 400)
      if (isLongStoryRoleId(roleId)) return json({ ok: true, messages: [] })
      if (!(await loadAllow(env)).includes(roleId)) return json({ ok: true, messages: [] })
      const raw = await env.WAKE_STATE.get(key(roleId), 'json')
      // 2026-12-19：收件箱空就不写（以前每次打开 App 都写一次，还会给没登记的 id 建空状态）。
      if (!raw || !Array.isArray(raw.inbox) || !raw.inbox.length) return json({ ok: true, messages: [] })
      const state = normalizeState(raw, now)
      const messages = state.inbox.slice()
      state.inbox = []
      await saveState(env, state)
      return json({ ok: true, messages })
    }
    if (url.pathname === '/llm-check' && request.method === 'GET') {
      const llmKey = env.LLM_KEY || await env.WAKE_STATE.get('config:llm-key')
      if (!env.LLM_BASE || !llmKey) return json({ ok: false, reason: 'llm-not-configured' })
      const r = await fetch(`${String(env.LLM_BASE).replace(/\/$/, '')}/models`, { headers: { authorization: `Bearer ${llmKey.trim()}` } })
      return json({ ok: r.ok, status: r.status, model: env.LLM_MODEL, keyLength: llmKey.length, trimmed: llmKey.trim().length })
    }
    if (url.pathname === '/state' && request.method === 'GET') {
      const roleId = String(url.searchParams.get('roleId') || '').trim()
      if (!roleId) return json({ ok: false, error: '缺少 roleId' }, 400)
      return json({ ok: true, state: publicState(await loadState(env, roleId, now), now) })
    }
    return json({ ok: false, error: '未找到接口' }, 404)
  },
}

function publicState(state, now) {
  return { roleId: state.roleId, roleName: state.roleName, thoughts: state.thoughts, lastChatAt: state.lastChatAt, dailyDay: beijingDay(now), dailySent: state.dailySent, lastSentAt: state.lastSentAt, inboxCount: state.inbox.length, wakePackage: state.wake ? { history: state.wake.history.length, systemChars: state.wake.system.length, memoryChars: state.wake.memory.length, syncedAt: state.wake.syncedAt } : null, lastDecision: state.lastDecisionReason || '' }
}

export { runRole, runBarkJobs, cleanBarkJob, loadRoleIds }
export default worker
