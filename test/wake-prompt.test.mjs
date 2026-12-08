import assert from 'node:assert/strict'
import test from 'node:test'
import { buildWakeMessages, parseWakeOutput, normalizeWakePackage, WAKE_RULE, absTime, elapsedText, partOfDay, looksLikeServiceTone, TURN_OPEN } from '../src/wake-prompt.mjs'
import { normalizeState, recordChat, applyDecision } from '../src/core.mjs'
import { runRole } from '../src/index.mjs'

const at = (hour, minute = 0, day = '2026-12-08') => Date.parse(`${day}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`)
const SYSTEM = '你是顾祁砚。（完整角色卡……）\n\n【时间判断】……'
const pkg = normalizeWakePackage({
  system: SYSTEM,
  memory: '【相关记忆】[12月6日 周日 08:05·前天] 她闪到腰',
  facts: { userName: '惟惟' },
  history: [
    { role: 'user', text: '早呀', ts: at(9, 0, '2026-12-07') },
    { role: 'assistant', text: '早，腰好点没', ts: at(9, 1, '2026-12-07') },
    { role: 'user', text: '我去睡个午觉', ts: at(10, 5) },
    { role: 'assistant', text: '去吧，睡醒叫我', ts: at(10, 6) },
  ],
})

test('时间文字：绝对日期+星期、时段、距今', () => {
  assert.equal(absTime(at(13, 2), at(13, 2)), '12月8日 周二 13:02')
  assert.equal(partOfDay(13), '下午')
  assert.equal(partOfDay(2), '深夜')
  assert.equal(partOfDay(6), '清晨')
  assert.equal(elapsedText(at(10, 5), at(13, 2)), '3 小时前')
  assert.equal(elapsedText(at(12, 40), at(13, 2)), '22 分钟前')
  assert.equal(elapsedText(at(22, 0, '2026-12-07'), at(13, 2)), '15 小时前')
  assert.equal(elapsedText(at(9, 0, '2026-12-05'), at(13, 2)), '3 天前')
})

test('system = App 同步的原样人设 system + 固定唤醒规则；两次唤醒 system 逐字相同', () => {
  const a = buildWakeMessages({ pkg, state: { roleName: '顾祁砚' }, thought: '想念', now: at(13, 2) })
  const b = buildWakeMessages({ pkg, state: { roleName: '顾祁砚' }, thought: '好奇', now: at(16, 40) })
  assert.equal(a[0].role, 'system')
  assert.ok(a[0].content.startsWith(SYSTEM))
  assert.ok(a[0].content.endsWith(WAKE_RULE))
  assert.equal(a[0].content, b[0].content, '动态内容不能进 system')
  assert.ok(!a[0].content.includes('13:02'))
})

test('历史是原文，按天加〔日期〕，最后一条用户位是他视角的醒来情境', () => {
  const m = buildWakeMessages({ pkg, state: { roleName: '顾祁砚' }, thought: '想念', now: at(13, 2) })
  assert.deepEqual(m.map(x => x.role), ['system', 'user', 'assistant', 'user', 'assistant', 'user'])
  assert.ok(m[1].content.startsWith('〔12月7日 周一 09:00〕\n早呀'))
  assert.ok(m[3].content.startsWith('〔12月8日 周二 10:05〕\n我去睡个午觉'))
  const tail = m[m.length - 1].content
  assert.ok(tail.startsWith(TURN_OPEN))
  assert.ok(tail.includes('现在是 12月8日 周二 13:02（下午'))
  assert.ok(tail.includes('惟惟最后一条消息是 12月8日 周二 10:05（3 小时前）'))
  assert.ok(tail.includes('「我去睡个午觉」'))
  assert.ok(tail.includes('今天你还没主动找过惟惟'))
  assert.ok(tail.includes('她闪到腰'), '召回的记忆在本轮背景里')
  assert.ok(tail.includes('[不发]'))
  assert.ok(!/请主动发起|请判断现在是否真的想主动找用户/.test(m.map(x => x.content).join('\n')))
})

test('最后一条是她的话时，背景接在她那条后面（不新起用户消息）', () => {
  const p = normalizeWakePackage({ system: SYSTEM, history: [{ role: 'assistant', text: '在干嘛', ts: at(9) }, { role: 'user', text: '开会，晚点说', ts: at(9, 5) }] })
  const m = buildWakeMessages({ pkg: p, state: {}, now: at(12) })
  assert.equal(m.length, 3)
  assert.ok(m[2].content.startsWith('〔12月8日 周二 09:05〕\n开会，晚点说\n\n' + TURN_OPEN))
})

test('上次主动发的消息：带〔·你主动发的〕标记，背景里说清她回没回', () => {
  const p = normalizeWakePackage({ system: SYSTEM, history: [
    { role: 'user', text: '晚安', ts: at(23, 0, '2026-12-07') },
    { role: 'assistant', text: '晚安', ts: at(23, 1, '2026-12-07') },
    { role: 'assistant', text: '醒了没，懒猫', ts: at(9, 30), proactive: true },
  ] })
  const m = buildWakeMessages({ pkg: p, state: {}, now: at(13) })
  assert.ok(m.some(x => x.role === 'assistant' && x.content.includes('〔12月8日 周二 09:30·你主动发的〕\n醒了没，懒猫')))
  const tail = m[m.length - 1].content
  assert.ok(tail.includes('你上一次主动找她是 12月8日 周二 09:30（3.5 小时前），你说的是「醒了没，懒猫」，她到现在还没回'))
  // 服务器自己记得的那条（App 还没拉回去）也算
  const m2 = buildWakeMessages({ pkg: normalizeWakePackage({ system: SYSTEM, history: [{ role: 'user', text: '下班了', ts: at(18) }] }), state: { lastSentAt: at(19), lastSentText: '到家没' }, now: at(21) })
  assert.ok(m2[m2.length - 1].content.includes('你说的是「到家没」，她到现在还没回'))
  const m3 = buildWakeMessages({ pkg: normalizeWakePackage({ system: SYSTEM, history: [{ role: 'user', text: '到了', ts: at(19, 30) }] }), state: { lastSentAt: at(19), lastSentText: '到家没' }, now: at(21) })
  assert.ok(m3[m3.length - 1].content.includes('她后来回过你了'))
})

test('历史没有时间戳（惟境长剧情）：按最后一次同步时间算她上一条', () => {
  const p = normalizeWakePackage({ system: SYSTEM, history: [{ role: 'user', text: '我先去洗澡' }, { role: 'assistant', text: '去吧' }] })
  const m = buildWakeMessages({ pkg: p, state: { lastChatAt: at(21) }, now: at(22, 30) })
  assert.ok(m.at(-1).content.includes('她最后一条消息是 12月8日 周二 21:00（1.5 小时前），她说的是：「我先去洗澡」'))
  assert.ok(!m[1].content.includes('〔'), '没有时间就不加日期标记')
})

test('旧版 App（只有摘要）也走新排布：摘要进本轮背景，不再是任务指令', () => {
  const m = buildWakeMessages({ pkg: null, state: { roleName: '伯恩', personaSummary: '你是伯恩。', recentSummary: '她：好累\n他：抱抱', lastChatAt: at(10) }, thought: '担心', now: at(15) })
  assert.equal(m[0].content, '你是伯恩。\n\n' + WAKE_RULE)
  assert.equal(m.length, 2)
  assert.ok(m[1].content.includes('她：好累'))
  assert.ok(m[1].content.includes('你们上次聊天是 12月8日 周二 10:00（5 小时前）'))
})

test('输出解析：[不发] 跳过、客服腔拦下、剥思考/日期/标记', () => {
  assert.equal(parseWakeOutput('[不发]').send, false)
  assert.equal(parseWakeOutput('【不发】').send, false)
  assert.equal(parseWakeOutput('NO_SEND').send, false)
  assert.equal(parseWakeOutput('不发。').send, false)
  assert.equal(parseWakeOutput('想了想还是 [不发]').send, false)
  assert.equal(parseWakeOutput('睡醒了吗？有什么需要随时找我。').reason, 'service-tone')
  assert.equal(parseWakeOutput('有什么我可以帮你的吗').send, false)
  assert.ok(looksLikeServiceTone('需要我做什么吗'))
  const r = parseWakeOutput('<think>她在午睡</think>〔12月8日 周二 13:02〕\n醒了没，我刚开完会，饿死了[记忆:12月8日她午睡]')
  assert.deepEqual([r.send, r.text], [true, '醒了没，我刚开完会，饿死了'])
  assert.equal(parseWakeOutput('一直在想你那个腰').send, true)
})

test('state 保留 wake 包、上次主动内容；聊天同步更新', () => {
  let s = normalizeState({ roleId: 'q', wake: { system: SYSTEM, history: [{ role: 'user', text: 'hi', ts: at(9) }], facts: { userName: '惟惟' } } }, at(10))
  assert.equal(s.wake.history.length, 1)
  assert.equal(s.wake.userName, '惟惟')
  s = normalizeState(JSON.parse(JSON.stringify(s)), at(10))
  assert.equal(s.wake.userName, '惟惟', 'KV 往返不丢')
  s = applyDecision({ ...s, thoughts: { 想念: .9 } }, { send: true, thought: '想念', text: '吃了没' }, at(12))
  assert.equal(s.lastSentText, '吃了没')
  s = recordChat(s, at(13), at(13))
  assert.equal(s.wake.history.length, 1)
  assert.equal(normalizeWakePackage({ system: '', history: [] }), null)
  assert.equal(normalizeWakePackage({ system: 'x'.repeat(200000), history: [] }).system.length, 80000)
})

class MemoryKV { constructor() { this.values = new Map() } async get(k, t) { const v = this.values.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v } async put(k, v) { this.values.set(k, v) } }

test('runRole：请求里是完整人设 system + 原文 + 醒来情境；[不发] 不进收件箱', async () => {
  for (const [reply, expectSent] of [['醒了吗，我刚想到你那个腰', true], ['[不发]', false], ['有需要随时找我哦', false]]) {
    const kv = new MemoryKV()
    kv.values.set('role:q', JSON.stringify({ roleId: 'q', roleName: '顾祁砚', lastTickAt: at(12), lastChatAt: at(10, 6), lastSentAt: 0, thoughts: { 想念: .9 }, wake: { system: SYSTEM, history: pkg.history, memory: pkg.memory, facts: { userName: '惟惟' } } }))
    let sent
    globalThis.fetch = async (url, options) => { if (String(url).includes('/chat/completions')) { sent = JSON.parse(options.body); return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] })) } return new Response('{}') }
    const result = await runRole({ WAKE_STATE: kv, LLM_BASE: 'https://llm.example', LLM_MODEL: 't', LLM_KEY: 'k' }, 'q', at(13, 2))
    assert.equal(result.sent, expectSent, reply)
    assert.ok(sent.messages[0].content.startsWith(SYSTEM))
    assert.ok(sent.max_tokens >= 600)
    assert.ok(sent.messages[sent.messages.length - 1].content.includes('3 小时前'))
    const saved = JSON.parse(kv.values.get('role:q'))
    assert.equal(saved.inbox.length, expectSent ? 1 : 0)
    if (expectSent) assert.equal(saved.lastSentText, reply)
  }
})
