import assert from 'node:assert/strict'
import test from 'node:test'
import worker, { runRole, loadAllow, DEFAULT_WAKE_ALLOW, deviceBucket, DEVICE_GAP_MS } from '../src/index.mjs'

class CountingKV {
  constructor() { this.values = new Map(); this.puts = 0 }
  async get(key, type) { const v = this.values.get(key); if (v == null) return null; return type === 'json' ? JSON.parse(v) : v }
  async put(key, value) { this.puts++; this.values.set(key, value) }
  async delete(key) { this.values.delete(key) }
}
const at = (hour, minute = 0, day = '2026-12-19') => Date.parse(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`)
const GU = 'ms4rdjgk3e69j'
const XIE = 'pw|persona-bad1f956-124b-4c98-abf1-51f3a6222cde|persona-bad1f956-124b-4c98-abf1-51f3a6222cde-w1'
const env = (kv, extra = {}) => ({ WAKE_STATE: kv, WAKE_KEY: 'k', LLM_BASE: 'https://llm.example', LLM_MODEL: 'm', LLM_KEY: 'x', ...extra })
const req = (path, method = 'GET', body) => new Request('https://wake.example' + path, { method, headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
const cron = async (kv, t) => { const real = Date.now; Date.now = () => t; try { const c = ctx(); await worker.scheduled({ scheduledTime: t }, env(kv), c); return (await c.done())[1] } finally { Date.now = real } }
const ctx = () => { const p = []; return { waitUntil: x => p.push(x), done: () => Promise.all(p) } }
const ready = (roleId, device, extra = {}) => JSON.stringify({ roleId, roleName: 'r', pushDevice: device, lastTickAt: at(10), lastChatAt: at(8), lastSentAt: at(8), thoughts: { 想念: .8 }, ...extra })
const stubFetch = () => {
  const calls = []
  globalThis.fetch = async (url, o) => {
    calls.push({ url: String(url), o })
    if (String(url).includes('/chat/completions')) return new Response(JSON.stringify({ choices: [{ message: { content: '在干嘛呢，刚想起你。' } }] }), { status: 200 })
    return new Response('{}', { status: 200 })
  }
  return calls
}

test('默认白名单只有顾祁砚和一个谢聿衡；KV wake:allow 可覆盖', async () => {
  const kv = new CountingKV()
  assert.deepEqual(await loadAllow(env(kv)), [GU, XIE])
  assert.equal(DEFAULT_WAKE_ALLOW.length, 2)
  kv.values.set('wake:allow', JSON.stringify([GU]))
  assert.deepEqual(await loadAllow(env(kv)), [GU])
})

test('不在白名单的 /sync：照收 ok，但不存、不登记', async () => {
  const kv = new CountingKV()
  const r = await (await worker.fetch(req('/sync', 'POST', { roleId: 'burne-main', roleName: 'Bourne', lastChatAt: at(12), pushDevice: 'd' }), env(kv))).json()
  assert.equal(r.ok, true); assert.equal(r.skipped, 'wake-not-allowed')
  assert.equal(kv.puts, 0); assert.equal(kv.values.size, 0)
})

test('白名单里的 /sync 正常存并登记', async () => {
  const kv = new CountingKV()
  const r = await (await worker.fetch(req('/sync', 'POST', { roleId: GU, roleName: '顾祁砚', lastChatAt: at(12), pushDevice: 'd' }), env(kv))).json()
  assert.equal(r.ok, true); assert.equal(r.skipped, undefined)
  assert.deepEqual(JSON.parse(kv.values.get('roles:index')), [GU])
})

test('不在白名单的 /inbox 返回空，即使 KV 里还有旧消息也不动', async () => {
  const kv = new CountingKV()
  kv.values.set('role:burne-main', JSON.stringify({ roleId: 'burne-main', inbox: [{ id: '1', text: 'hi' }] }))
  const r = await (await worker.fetch(req('/inbox?roleId=burne-main'), env(kv))).json()
  assert.deepEqual(r.messages, []); assert.equal(kv.puts, 0)
})

test('cron 只跑白名单里的角色（roles:index 里混进别的也不跑）', async () => {
  const kv = new CountingKV()
  const calls = stubFetch()
  kv.values.set('roles:index', JSON.stringify(['burne-main', GU]))
  kv.values.set('role:burne-main', ready('burne-main', 'dev-b'))
  kv.values.set('role:' + GU, ready(GU, 'dev-g'))
  await cron(kv, at(12))
  assert.equal(calls.filter(x => x.url.includes('/chat/completions')).length, 1)
  assert.equal(JSON.parse(kv.values.get('role:burne-main')).inbox, undefined)
  assert.equal(JSON.parse(kv.values.get('role:' + GU)).inbox.length, 1)
})

test('同一台设备：一轮 cron 两个角色都够格也只发 1 条，3 小时后才轮到下一条', async () => {
  const kv = new CountingKV()
  const calls = stubFetch()
  kv.values.set('roles:index', JSON.stringify([GU, XIE]))
  kv.values.set('role:' + encodeURIComponent(GU), ready(GU, 'same-dev'))
  kv.values.set('role:' + encodeURIComponent(XIE), ready(XIE, 'same-dev'))
  const r1 = await cron(kv, at(12))
  assert.deepEqual(r1.map(x => x.sent), [true, false]); assert.equal(r1[1].reason, 'device-gap')
  assert.equal(calls.filter(x => x.url.includes('/schedule')).length, 1)
  // 2.5 小时后还在设备间隔内，第二个角色也不问模型
  const before = calls.length
  const r2 = await cron(kv, at(14, 30))
  assert.equal(r2.find(x => x.roleId === XIE).reason, 'device-gap')
  assert.equal(calls.length, before)
  const r3 = await cron(kv, at(15))
  assert.equal(r3.find(x => x.roleId === XIE).sent, true, JSON.stringify(r3))
})

test('不同设备互不影响；设备表只在真的发出时写', async () => {
  const kv = new CountingKV()
  stubFetch()
  kv.values.set('role:a', ready('a', 'dev-1')); kv.values.set('role:b', ready('b', 'dev-2'))
  const devices = {}
  assert.equal((await runRole(env(kv), 'a', at(12), devices)).sent, true)
  assert.equal((await runRole(env(kv), 'b', at(12), devices)).sent, true)
  const map = JSON.parse(kv.values.get('wake:devices'))
  assert.equal(Object.keys(map).length, 2)
  assert.equal(map[await deviceBucket('dev-1')], at(12))
  assert.ok(!kv.values.get('wake:devices').includes('dev-1'), '设备表只存哈希')
  // 被设备间隔挡住时零写入
  kv.values.set('role:c', ready('c', 'dev-1'))
  const puts = kv.puts
  assert.equal((await runRole(env(kv), 'c', at(12) + DEVICE_GAP_MS - 60000)).reason, 'device-gap')
  assert.equal(kv.puts, puts)
})

test('Bark 叫醒不受白名单影响', async () => {
  const kv = new CountingKV()
  const calls = stubFetch()
  kv.values.set('wake:allow', JSON.stringify([GU]))
  const now = Date.now()
  assert.equal((await (await worker.fetch(req('/bark/schedule', 'POST', { barkKey: 'abcdef123', at: now, repeat: 1, group: 'burne' }), env(kv))).json()).ok, true)
  assert.equal((await (await worker.fetch(req('/bark/test', 'POST', { barkKey: 'abcdef123', title: 'Bourne' }), env(kv))).json()).ok, true)
  const c = ctx(); await worker.scheduled({ scheduledTime: now + 1000 }, env(kv), c); await c.done()
  assert.equal(calls.filter(x => x.url.includes('api.day.app')).length, 2)
})
