import assert from 'node:assert/strict'
import test from 'node:test'
import worker, { runRole, isLongStoryRoleId } from '../src/index.mjs'
import { normalizeState, canAttemptWake } from '../src/core.mjs'

class CountingKV {
  constructor() { this.values = new Map(); this.puts = 0; this.deletes = 0 }
  async get(key, type) { const v = this.values.get(key); if (v == null) return null; return type === 'json' ? JSON.parse(v) : v }
  async put(key, value) { this.puts++; this.values.set(key, value) }
  async delete(key) { this.deletes++; this.values.delete(key) }
}
const at = (hour, minute = 0, day = '2026-12-19') => Date.parse(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`)
const env = kv => ({ WAKE_STATE: kv, WAKE_KEY: 'k', WAKE_ALLOW: 'q,pw|a|b', LLM_BASE: 'https://llm.example', LLM_MODEL: 'm', LLM_KEY: 'x' })
const req = (path, method = 'GET', body) => new Request('https://wake.example' + path, { method, headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
const ctx = () => { const p = []; return { waitUntil: x => p.push(x), done: () => Promise.all(p) } }

test('闸门没过不写 KV', async () => {
  const kv = new CountingKV()
  kv.values.set('role:q', JSON.stringify({ roleId: 'q', lastTickAt: at(12), lastChatAt: at(12), thoughts: { 想念: .1 } }))
  const r = await runRole(env(kv), 'q', at(12, 10))
  assert.equal(r.sent, false); assert.equal(kv.puts, 0)
})

test('dailyDay 按今天写回，每日 4 条上限生效', () => {
  const s = normalizeState({ roleId: 'q', dailyDay: '2026-11-23', dailySent: 9 }, at(12))
  assert.equal(s.dailyDay, '2026-12-19'); assert.equal(s.dailySent, 0)
  const four = normalizeState({ ...s, dailySent: 4, thoughts: { 想念: .9 } }, at(15))
  assert.equal(canAttemptWake(four, at(15)).reason, 'daily-limit')
})

test('模型不发后 90 分钟内不再问模型', () => {
  const s = normalizeState({ roleId: 'q', lastDecisionAt: at(12), lastSentAt: at(8), thoughts: { 想念: .9 } }, at(13))
  assert.equal(canAttemptWake(s, at(13)).reason, 'no-send-cooldown')
  assert.equal(canAttemptWake(s, at(13, 31)).ok, true)
})

test('空收件箱 /inbox 不写，也不给陌生 id 建状态', async () => {
  const kv = new CountingKV()
  const res = await worker.fetch(req('/inbox?roleId=nobody'), env(kv))
  assert.deepEqual((await res.json()).messages, []); assert.equal(kv.puts, 0)
})

test('长剧情（裸 UUID）sync 被忽略，不登记不写', async () => {
  const kv = new CountingKV()
  assert.equal(isLongStoryRoleId('1f41c2c5-6285-41e1-823c-6de5f1663ea1'), true)
  assert.equal(isLongStoryRoleId('pw|persona-1f41c2c5-6285-41e1-823c-6de5f1663ea1|w1'), false)
  assert.equal(isLongStoryRoleId('ms4rdjgk3e69j'), false)
  const res = await worker.fetch(req('/sync', 'POST', { roleId: '1f41c2c5-6285-41e1-823c-6de5f1663ea1', roleName: '谢聿衡' }), env(kv))
  assert.equal((await res.json()).skipped, 'long-story-no-wake'); assert.equal(kv.puts, 0)
})

test('sync 内容没变不重复写；有新聊天才写', async () => {
  const kv = new CountingKV()
  const body = { roleId: 'pw|a|b', roleName: '秦放', personaSummary: 'p', recentSummary: 'r', lastChatAt: at(12), pushDevice: 'd', wake: { system: 's', history: [{ role: 'user', text: 'hi', ts: at(12) }], syncedAt: 1 } }
  await worker.fetch(req('/sync', 'POST', body), env(kv))
  const first = kv.puts
  await worker.fetch(req('/sync', 'POST', { ...body, wake: { ...body.wake, syncedAt: 2 } }), env(kv))
  assert.equal(kv.puts, first)
  await worker.fetch(req('/sync', 'POST', { ...body, lastChatAt: at(13) }), env(kv))
  assert.equal(kv.puts, first + 1)
  const saved = JSON.parse(kv.values.get('role:' + encodeURIComponent('pw|a|b')))
  assert.ok(saved.wake && saved.wake.history.length === 1)
})

test('每分钟 cron：没有叫醒任务、不是半点时不写 KV', async () => {
  const kv = new CountingKV()
  kv.values.set('roles:index', JSON.stringify(['q']))
  const c = ctx()
  await worker.scheduled({ scheduledTime: at(12, 7) }, env(kv), c); await c.done()
  assert.equal(kv.puts, 0)
})

test('Bark 叫醒照旧：到点发送并重复', async () => {
  const kv = new CountingKV()
  const calls = []
  globalThis.fetch = async (url, o) => { calls.push({ url, o }); return new Response('{}', { status: 200 }) }
  const now = Date.now()
  const r = await worker.fetch(req('/bark/schedule', 'POST', { barkKey: 'abcdef123', at: now, repeat: 2, every: 3 }), env(kv))
  assert.equal((await r.json()).ok, true)
  const c = ctx(); await worker.scheduled({ scheduledTime: now + 1000 }, env(kv), c); await c.done()
  assert.ok(calls.some(x => String(x.url).includes('api.day.app')))
  assert.equal(JSON.parse(kv.values.get('bark:jobs')).length, 1)
})

test('/unregister 移出索引并删状态', async () => {
  const kv = new CountingKV()
  kv.values.set('roles:index', JSON.stringify(['a', 'b'])); kv.values.set('role:a', '{}')
  const r = await (await worker.fetch(req('/unregister', 'POST', { roleId: 'a' }), env(kv))).json()
  assert.equal(r.removedFromIndex, 1); assert.equal(r.deletedState, true)
  assert.deepEqual(JSON.parse(kv.values.get('roles:index')), ['b'])
})
