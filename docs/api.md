# REST API 速查

完整 OpenAPI 文档: `http://<host>:8080/docs` (FastAPI 自动生成,nginx 反代)

## 登录

默认开着,账号 `admin`、初始口令 `admin`;设 `AUTH_DISABLED=1` 才关(见[部署文档](deployment.md#登录))。没带有效会话时,其余接口回 `401` 并带响应头 `X-Login-Required: 1`;口令还是初始的时候回 `403` 并带 `X-Password-Change: 1`。接口响应一律带 `Cache-Control: no-store`。

| Method | Path | 说明 |
|---|---|---|
| GET | `/api/auth/status` | `{enabled, ok, must_change}`:有没有开登录、当前会话是否有效、是否还得换初始口令 |
| POST | `/api/auth/login` | `{username, password}` → 种下会话 cookie,回 `{ok, must_change}`。不对 `401`,试错太多 `429`(带 `Retry-After`) |
| POST | `/api/auth/password` | `{old_password, new_password}`:换口令,新口令至少 8 位;还是初始口令时不用给 `old_password`。别的设备的会话随之失效 |
| POST | `/api/auth/logout` | 清掉本设备的会话 |

## 核心 CRUD

| Method | Path | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查 |
| GET / POST / PATCH / DELETE | `/api/items[/{id}]` | 物品 CRUD |
| GET | `/api/items/export.csv` | CSV 导出。前面是物品(位置写全路径),末尾以 `#` 开头的行是全部位置,连尺寸和分层一起带着 |
| GET | `/api/items/import-template.csv` | 导入模板 |
| POST | `/api/items/import?mode=upsert\|append\|replace&dry_run=&clear_empty=` | CSV 导入,见下面「导入 CSV」 |
| GET | `/api/items/depleted` | 库存 ≤ 0 的"待补充"列表 (与"待归位"是两类提醒) |
| POST/GET | `/api/items/{id}/transactions` | 单品流水。记一笔时请求体里也要带 `item_id`,和路径上的一致 |
| GET | `/api/transactions?q=&action=&item_id=&location_id=&since=&until=&limit=&offset=` | 全局流水筛选 (每条带 `undoable` + `undo_note`)。`action` 是 `take_out` / `put_in` / `consume` / `adjust` / `move`;`move`(挪动)多带一个 `from_location_path`,按位置筛时两头都查得到。`offset` 配合 `limit` 往前翻;`since` / `until` 是服务器本地时间,不带时区 |
| GET | `/api/transactions/pending-returns` | 借出未归位列表 (按物品滚动 take_out − put_in − consume 结余,下限 0;盘点和挪动不算) |
| GET / POST / PATCH / DELETE | `/api/locations[/{id}]` | 位置 CRUD (含 home / room / 容器 / 家具)。`geometry` 原样存取,字段见 [架构文档](architecture.md#数据模型要点) |

### 导入 CSV

编码认 UTF-8(带不带 BOM)、UTF-16、GBK;分隔符认逗号、制表符、分号;表头中英文都行,只有「名称」必须有。

| 参数 | 含义 |
|---|---|
| `mode=upsert`(默认) | 按名称对:同名的照表格改,没有的新增。同名有好几件时再按位置分,分不出的不动并说明 |
| `mode=append` | 每一行都当新物品 |
| `mode=replace` | 先清空物品和流水,再按表格重建(表格里没有一行能用时不清) |
| `dry_run=true` | 只算不写,返回的内容和真导一样 |
| `clear_empty=true` | 空格子也照着清空。默认空格子不动原来的内容;表格里没有的列永远不动 |

返回:`created` / `updated` / `unchanged` 是件数,`rows[]` 逐行写新增了什么、哪一栏从什么改成什么,`skipped[]` 是没导的行和
原因,`warnings[]`、`new_locations[]`(会新建的位置)、`unused_columns[]`(认不出的列)。只要真的要写,就先把现有数据存一份到
`data/_pre_import_<时间戳>/`,名字在 `snapshot` 里。

## 语音 / AI

| Method | Path | 说明 |
|---|---|---|
| POST | `/api/voice/intent` | `{text, context?}` → IntentResult(含 candidates / recommendations / missing / operations) |
| POST | `/api/voice/apply` | `{text, plan_id, decisions[]}` → 执行用户确认过的方案, **单事务** |
| GET | `/api/voice/stt[?warm=1]` | 眼下由谁来认:`engine` = `local` / `whisper` / `browser`;本机用不了时 `local.reason` 写着原因。`warm=1` 顺便先把模型加载好 |
| POST | `/api/voice/transcribe[?partial=1]` | 上传录音(字段 `audio`,本机识别要 16 位 PCM 的 WAV)→ `{text, heard, engine, ms}`。`text` 是按家里的名字改过错字的,`heard` 是原来听到的;`partial=1` 表示话还没说完,只给字幕用 |
| POST | `/api/voice/heard` | `{text}` → 只改错字。给浏览器自带的识别用 |

### 说处境、问里面有什么

不点名要哪件东西的话,结果不走 `operations[]`:

| 说的话 | `intent` | 看哪些字段 |
|---|---|---|
| "我摔倒了"、"我要骑车了" | `assist` | `recommendations[]` = `{item_id, need, purpose}`,`need` 是在解决哪件事(消毒、止血),按它分组显示;`missing[]` = `{name, need}`,家里没有的 |
| "药箱里有什么" | `list` | `candidates[]` 是里面的全部东西(最多 50 条),直接查库,不调模型 |

`recommendations[]` 里的每一件都核对过确实在库。规则见
[架构文档](architecture.md#一句话怎么变成操作)。

返回里的 `source` 写着是谁答的:`local`(没问模型)或 `ai`。`context: {force_ai: true}` 跳过本地、直接问模型(界面上的
「让 AI 再想想」)。模型连不上、按字面答的,`speech` 开头会写明。

### 方案 (plan) 与执行 (apply)

`/api/voice/intent` 传 `context: {plan_only: true}` → **只解析不落库**,返回
`stage="plan"` + `plan_id`,`operations[]` 每条带:

| 字段 | 含义 |
|---|---|
| `options[]` | 可落到的目标。`key` = `"new"` / `"skip"` / `"i:<item_id>"`;`kind` = `exact`/`fuzzy`/`new`。已有的还带 `stock`:现在有几件;`still_out`:拿走过、还没放回的件数。放入时再带 `quantity`:选它就加几件,0 = 只换位置 |
| `selected` | 预选的 key。**模糊命中一律预选 `new`** |
| `allow_new` | 是否有"新建"选项(取出/用完为 false) |
| `force_new` | 用户说了"新增/新建/添加" → 不做同名合并 |
| `reason` | 这么预选的原因,给用户看 |
| `keep_quantity` | true = 件数不变,只换位置(库里那件挪个地方)。什么时候算挪动,见 [语音文档](voice.md#放到算挪动还是算存入) |
| `pending` | true = 待确认。`find` 当场查完,"本来就在那儿"的没有要改的,都为 false |

`/api/voice/apply` 的 `decisions[]`:`{intent, option_key, new_item_name?, location_id?,
location_name?, quantity, keep_quantity?}`(`keep_quantity=true` 时记一条 `move`,不看 `quantity`)→ 返回 `stage="applied"`,`operations[]` 每条带 `location_path` 和操作之后的
`remaining`,新建的也有。

服务端 `voice.confirm_before_apply` 是最终裁决权:关掉时即使传了 `plan_only` 也直接执行,照的是同一份
方案里预选的那几项。有两种情况不会直接动:

- **要人拿主意的**:删除、没认准是哪件、位置有重名或没登记过、库里没有要新建。一句话里只要有一条这样,
  整句都退回方案(`stage="plan"`),让人来挑
- **说得清楚但把握低的**(`confidence` 低于 `voice.confidence_threshold`):返回 `needs_confirmation=true` 和
  `pending_action`,要问的话在 `speech` 里。用户同意后把 `{confirmed: true, pending_action}` 放进 `context`,
  同一句话再发一次,就照它做,不再调模型

群机器人不走这个接口,要不要先问由它自己判断,见 [群机器人](bots/README.md#通用行为)。

## 撤销 / 改正

| Method | Path | 说明 |
|---|---|---|
| POST | `/api/revise/undo` | `{transaction_id}` → 撤销一条流水:数量照当时真正变动的件数还回去,存入时顺带挪了地方的也搬回原处 |
| POST | `/api/revise/redirect` | `{transaction_id, target}` → 撤销后改到正确目标重做, 单事务 |

`undoable` / `undo_note` 由服务端算,判据与 `/api/revise/undo` 的护栏一致:必须是
`take_out/put_in/consume/move`、是**该物品的最后一条**流水、物品还在。前端只拿到最近 N 条,
自己判断不了第二条。

撤销新建时一起产生的那条 `put_in`,物品档案一并删除;之后补货的 `put_in` 只减回库存,物品还在。
升级之前的老流水没记操作前的样子,只能按流水上写的件数还,位置不动。

## 配置 / 诊断 / 审计

| Method | Path | 说明 |
|---|---|---|
| GET / PATCH | `/api/settings` | 运行时配置 (API key / 加签秘钥等敏感字段脱敏返回) |
| POST | `/api/settings/test-llm` | 测试当前 LLM 配置 |
| GET | `/api/diag` | 完整诊断信息 (counts, LLM 配置, Python 版本, **飞书长连接健康状态**...) |
| GET | `/api/logs?since_id=&level=` | 增量拉取后端日志 |
| POST | `/api/logs/client` | 前端日志上报 |
| GET | `/api/audit?entity_type=&action=&q=&since=&until=&limit=` | 审计日志 (Git-blame 风格) |

`PATCH /api/settings` 里 `voice.phrases` 是语音页「可以这样说」的句子(最多 30 句,每句 60 字,空的和重复的会去掉;
空列表 = 自动出)。

## 自动补全

| Method | Path | 说明 |
|---|---|---|
| GET | `/api/enrich` | 还缺多少:`missing`;正在补时 `running` 为真,`done` / `total` 是进度;`error` 是上次没问成模型的原因 |
| POST | `/api/enrich/run` | 把缺的都补上,排上队就返回 |
| GET | `/api/enrich/history?limit=` | 补过什么,按批 |
| POST | `/api/enrich/undo` | `{batch, item_id?}` → 撤销一批或其中一件;后来又改过的栏目不动,列在 `kept` 里 |
| POST | `/api/enrich/suggest` | `{name, category, aliases, tags, note, location_id}` → 给正在填的物品提建议,只含空着的栏目,不写库 |

规则见 [架构文档](architecture.md#自动补全)。

## 机器人 Webhook

| Method | Path | 说明 |
|---|---|---|
| POST | `/api/dingtalk/webhook?timestamp=&sign=` | 钉钉自定义机器人入站消息 |
| GET / POST | `/api/dingtalk/test` | 钉钉配置 liveness check |

Telegram 和飞书走出站长连接,无 HTTP 端点。

## 备份 / 恢复 (WebDAV)

| Method | Path | 说明 |
|---|---|---|
| GET / PATCH | `/api/backup/settings` | WebDAV 备份配置 (URL / 账号密码 / 组件 / 调度 / GFS 保留,敏感字段脱敏返回) |
| POST | `/api/backup/test` | 测试 WebDAV 连通性 |
| POST | `/api/backup/run` | 立即执行一次备份,`components` 可覆盖默认选择 |
| GET | `/api/backup/list` | 列出远端已有备份点 |
| GET | `/api/backup/download/{name}` | 下载某个备份包 |
| DELETE | `/api/backup/{name}` | 删除某个备份点 |
| POST | `/api/backup/restore` | 从 WebDAV 上已有的备份点恢复 |
| POST | `/api/backup/restore-upload` | 从用户上传的备份包恢复 (无需 WebDAV)。两个恢复接口都能带 `dry_run`(只看里面有什么)和 `targets`(恢复哪几样) |
| GET | `/api/backup/export-all` | 整机导出 zip (换服务器用,含登录口令和本地根证书);用 `restore-upload` 导入 |

详见 [`docs/backup.md`](backup.md)。

## 数据持久化

数据目录布局、证书生命周期(CA 持久 / 服务器证书每次启动按 `LAN_IP` 重签)、
`logs/` 等完整清单是部署文档的内容,不在这里重复,见
[`docs/deployment.md` 的「数据持久化」章节](deployment.md#数据持久化)。
