# role-wake

给角色一个克制的「自己的小心思」：用户不在时，想念、分享欲、担心、好奇会随沉默慢慢上涨；超过阈值后，Worker 才会让模型判断这一刻要不要主动发一两句。

本项目借鉴了 [WrenWen](https://github.com/ssxl0126/WrenWen) 文档中关于“驱动条 / 唤醒回合 / 静默与频率闸”的思路，但没有复制其代码，也没有接入其九维系统。这里采用精简的四种心思和 Cloudflare Worker + KV + Cron。

## 当前状态

已部署到 wake.zhouweiweihome.top（2026-12-19 起这个仓库 = 线上版本）。本仓库不包含任何模型密钥或 VAPID 私钥。

2026-12-19 起：
- **它是唯一写主动消息的地方。** gqy-push 自己的 AI 主动消息（「她已经大约N小时没打开聊天了…」）已在服务端关掉，gqy-push 只负责把这里的消息推到手机（`/schedule`）和普通提醒。
- 合入了此前只在线上的 Bark 叫醒（`/bark/schedule|test|cancel|list`，KV `bark:jobs`），所以 Cron 是每分钟 `* * * * *`；小心思仍只在整点/半点跑。
- 省 KV 写：闸门没过不写；收件箱空的 `/inbox` 不写；`/sync` 没有新聊天且内容没变不写；每分钟 Cron 只有到点的叫醒任务才写。
- 每天最多 4 条真正生效（以前 dailyDay 不更新）。模型回 [不发] 后 90 分钟内不再问模型。
- 惟境长剧情（roleId 为裸 UUID）不再唤醒：`/sync` 忽略、`/inbox` 返回空、Cron 跳过。
- `POST /unregister {roleId}`：移出 roles:index 并删除状态。`GET /health` 不需要密钥。

## 部署前准备

1. 创建一个 Cloudflare KV namespace，例如：

   ```sh
   npx wrangler kv namespace create WAKE_STATE
   npx wrangler kv namespace create WAKE_STATE --preview
   ```

2. 把返回的两个 ID 填入 `wrangler.toml` 的 `id` 和 `preview_id`。
3. 设置 Worker secrets：

   ```sh
   npx wrangler secret put WAKE_KEY
   npx wrangler secret put LLM_BASE
   npx wrangler secret put LLM_MODEL
   npx wrangler secret put LLM_KEY
   ```

   `LLM_BASE` 填 OpenAI 兼容 API 的 `/v1` 根地址，例如 `https://example.com/v1`；Worker 会请求 `${LLM_BASE}/chat/completions`。密钥只存在 Cloudflare，不进 Git。
4. 部署：

   ```sh
   npx wrangler deploy
   ```

   `wrangler.toml` 的 Cron 是每分钟 `* * * * *`（叫醒要准时）；小心思只在整点/半点跑。

## 接口

所有接口都要求：

```http
Authorization: Bearer <WAKE_KEY>
```

### `POST /sync`

App 每次主聊天结束后调用，只发送摘要，不发送全文：

```json
{
  "roleId": "gu-qiyan",
  "roleName": "顾祁砚",
  "personaSummary": "角色设定摘要，最多 6000 字",
  "recentSummary": "最近聊天摘要，最多 4000 字",
  "lastChatAt": 1795348800000,
  "pushDevice": "推送已开启时的本机 device",
  "pushUrl": "https://你的 App 页面地址/"
}
```

### `GET /inbox?roleId=gu-qiyan`

App 打开时读取该角色的主动消息。读取成功后该角色收件箱会被消费，避免反复插入；客户端如果请求超时，应在确认收到响应后再重试。

### `GET /state?roleId=gu-qiyan`

返回四种心思的公开调试状态、今日已发数量和收件箱数量，不返回模型密钥或完整摘要。

## 唤醒回合怎么问模型（2026-12-08 起）

以前只发一条 user 消息「请判断现在是否真的想主动找用户。想发就只写一两句」，人设是 6000 字摘要、近况 8 句没有时间，输出容易像客服。现在（`src/wake-prompt.mjs`）：

- App 的 `/sync` 可以多带 `wake`：`{ v: 2, system, history: [{ role, text, ts, proactive? }], memory, facts: { userName } }` —— 和正常聊天同一份稳定 system、带时间戳的近期原文（≤60 句）、那一轮按话题召回的记忆；`lastUserAt` 她最后一条的时间。
- 醒来时：system = `wake.system` 原样 + 固定 `WAKE_RULE`（每次逐字相同）；历史 = 原文（她每天第一条加〔日期〕、他主动发的加〔日期·你主动发的〕）；最后一条用户位只放「本轮背景」：现在的绝对时间和时段、她上一条是什么时候说了什么、过了多久、他上次主动找她是什么时候、她回没回、最冒头的心思、召回记忆。
- 模型可以只回 `[不发]`；命中客服腔（「有什么可以帮你」「需要我做什么」「随时找我」等）也当不发。`/state` 会显示 `wakePackage` 大小和 `lastDecision`。
- 旧版 App 只同步摘要时也走新排布（摘要放进本轮背景）。
- 可选变量：`LLM_MAX_TOKENS`（默认 1200）、`LLM_TIMEOUT_MS`（默认 30000）。

改完需要重新部署：`npx wrangler deploy`。

## 规则

- 北京时间 00:30–08:00 不发。
- 距上次聊天不足 30 分钟不发。
- 两条主动消息至少间隔 3 小时。
- 每个角色每天最多 4 条。
- 最高心思低于 0.65 时不调用模型。
- 模型返回「不发」时不会写入收件箱，也不会算主动消息。
- 模型请求 30 秒超时；未配置模型密钥时只涨心思、不发消息。
- 每个角色一份 KV 状态；角色 ID 只来自已签名的 `/sync`，不会从公开请求创建。

## 推送

顾祁砚和惟境现有 App 已经接入 `push.zhouweiweihome.top`，但该推送服务源码不在本仓库。推送开启时，App 在 `/sync` 提交本机 `pushDevice` 和页面地址 `pushUrl`；Worker 生成主动消息后复用 `/schedule` 立即发通知，同时仍把消息写进 `/inbox`。推送失败不会影响收件箱；App 打开时按消息唯一 ID 去重。Worker 不自带 VAPID，避免与现有推送服务产生两套订阅和重复消息。

## 测试

```sh
npm test
```

测试覆盖心思涨落、聊天后回落、北京时间静默时段、三小时最小间隔、每日上限、阈值、模型“不发”分支，以及有无 device、推送失败仍写入 inbox 和唯一消息 ID。
