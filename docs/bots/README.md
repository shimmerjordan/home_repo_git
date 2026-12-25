# 群机器人接入

允许在 IM 群里 **@机器人** 发指令:找东西、记取放、说处境("我摔倒了")让它推荐该拿什么。
说得清楚的小改动直接做;删东西、没认准是哪件这类有风险的,先在群里回一份方案,等你回"确认"。

## 通讯方向决定能否家用

| 模式 | 谁发起连接 | 适合 |
|---|---|---|
| **inbound webhook** | 平台 → NAS | 有公网 IP / 端口转发 / 反向隧道 |
| **outbound 长连接 / 长轮询** | NAS → 平台 | 家庭网络,无公网 IP |

如果你的 NAS 没有公网 IP,**只能选 outbound 方案**。下表汇总主流选择:

| 方案 | 国内可用 | 不需要公网 | 工作量 | 备注 |
|---|---|---|---|---|
| [钉钉自定义机器人](dingtalk.md) | ✅ | ❌ 需 inbound | 低 | 加签校验 |
| [Telegram Bot](telegram.md) | ⚠ 需翻墙 | ✅ 长轮询 | 低 | 最简单,单 token |
| [飞书 Lark Stream Mode](feishu.md) | ✅ | ✅ WebSocket | 中 | **推荐:国内 + 不需公网** |
| QQ 官方 Q-Group Bot | ✅ | ✅ WebSocket | 中 | 需企业认证 / 个人版申请通过 |
| 企业微信应用 | ✅ | ❌ inbound 回调 | 中 | 同钉钉,需公网 |
| Slack Socket Mode | ⚠ | ✅ WebSocket | 中 | 国内用户少 |
| Wechaty/itchat (微信个人号) | ✅ | ✅ | 高 | **违反微信 ToS,封号风险高,不推荐** |
| Server酱 / Bark | ✅ | ✅ (只能推) | 极低 | 无法接收命令 |

## 已实现的方案

- **[钉钉](dingtalk.md)** — `inbound webhook` + 加签校验。需要公网 / 内网穿透。
- **[Telegram](telegram.md)** — `getUpdates` 长轮询。NAS 主动出站,无需公网。需要能访问 telegram.org。
- **[飞书](feishu.md)** — `lark-oapi` WebSocket Stream Mode。NAS 主动出站,**国内可用 + 无需公网**。

## 通用行为

不管哪个平台,后端都会:
1. 按配置的白名单(staffId / chat_id / open_id)过滤,名单留空就是群里谁都能用
2. 去掉 `@bot` / `/command` 前缀,剩下的文字交给 [`services/botflow.py`](../../backend/app/services/botflow.py)
   的 `handle_bot_message` —— 三个平台共用这一份,理解和执行跟语音页走同一套代码
3. 先出方案、判断风险,再决定直接做还是先问(见下表)
4. 回一段**纯文本**。飞书的 `text` 消息不解析 Markdown,Telegram 遇到物品名里的下划线会直接报错,
   所以三端都不用标记语法,渲染都在 [`services/botfmt.py`](../../backend/app/services/botfmt.py)
5. 写日志,在 设置 → 诊断 里能看到

| 情况 | 怎么处理 |
|---|---|
| 找东西、问里面有什么、说处境 | 直接回答,不改数据 |
| 存取,说得清楚、对得上;或者明说了是"新增" | 直接做,回"已记录" |
| 一句话说了好几件,其中有要拿的库里没有 | 其余的照做,没有的列出来 |
| 删除物品、没认准是哪件、库里没有要新建、说的位置没登记过、一次改 3 条或更多、模型自己没把握(低于 设置 → 语音 里的百分比) | 回方案,等"确认"或"取消",5 分钟内有效 |
| 位置有重名,分不清是哪个 | 直接问是哪个,把话说完整再发一遍 |
| 需要确认、但认不出是谁在说话 | 不做,请对方私聊 |
| AI 服务不通 | 回一句固定的话,细节只进日志,不发到群里 |

等确认的方案按 **平台 + 会话 + 发言人** 记,别人回"确认"不算;中途说了别的,旧方案作废。
方案只在内存里,服务重启就没了。

页面上的"改库存前让我逐条确认"管不到群机器人:关了它,上面这些有风险的照样先问。

## 加新平台

想接 Slack / QQ Bot / 企业微信?复制 [`backend/app/services/telegram.py`](../../backend/app/services/telegram.py)
或 [`feishu.py`](../../backend/app/services/feishu.py) 当模板,改:

- 协议(长轮询 / WebSocket / SDK 事件)
- 鉴权(token / app_id+secret / OAuth2)
- 消息解析(各家都有自己的 `text.content` / `message.body` 字段名)
- 回复 API(各家的 `sendMessage` 等价物)

收到消息后只要一行,风险判断、等确认、执行、回复文字都在里面:

```python
reply = await handle_bot_message("slack", chat_id, sender_id, text, db, cfg)
```

`sender_id` 要给稳定的用户 id,给不出来的话,需要确认的操作一律不会执行。
