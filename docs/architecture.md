# 架构与项目结构

## 运行时拓扑

```
        iPad Safari (https://nas:8443)
                 │
                 ▼
    ┌────────────────────────────┐
    │  容器 storage-app           │   ← entrypoint.sh 先签证书, 再 exec supervisord 带起下面两个进程
    ├────────────────────────────┤
    │  nginx (80 / 443, 自签证书) │   ← 唯一对外端口
    │  ├─ /          静态 Vue 3   │
    │  ├─ /ca.crt    本地 CA      │   ← iPad 装这个
    │  └─ /api/, /docs → 反代     │
    │              │ 同容器回环   │   ← 127.0.0.1:8000, 不走 docker network
    ├──────────────┴─────────────┤
    │  FastAPI 127.0.0.1:8000     │   ← 不暴露到容器外
    │  ├─ /api/items, /locations  │
    │  ├─ /api/voice/intent       │
    │  ├─ /api/voice/transcribe   │   ← 本机语音模型 /opt/stt, 就在这个进程里
    │  │        └─ 选了 Whisper ──┼──► Whisper :9000 (独立容器 storage-whisper, 可选 profile)
    │  ├─ /api/revise/undo|redirect│
    │  ├─ /api/dingtalk/webhook   │ ← 钉钉 inbound
    │  ├─ /api/settings           │
    │  ├─ /api/diag, /api/logs    │
    │  ├─ /api/backup/* ──────────┼──► 你配置的 WebDAV (可选, 定时/手动)
    │  ├─ summary + intent + 置信度
    │  ├─ OpenAI 兼容 client ─────┼──► 你配置的任何 LLM URL
    │  ├─ Telegram poller ────────┼──► api.telegram.org (outbound)
    │  └─ Feishu WS supervisor ───┼──► open.feishu.cn (outbound, lark-oapi)
    └──────────────┬─────────────┘
                   │ 唯一挂载: ./data → /app/data
        ./data/storage.db (SQLite)
        ./data/config.json (运行时配置)
        ./data/logs/       (后端日志)
        ./data/certs/      (本地 CA + 服务器证书)
```

前后端原先是 `storage-frontend` + `storage-backend` 两个容器,现在合成一个 `storage-app`:
省掉一次跨容器 HTTP、少一份镜像、日志在一处。Whisper 仍是独立容器 —— 它镜像大、启动慢、
按 profile 可选,且后端靠 docker DNS 名 `whisper` 找它,**服务名不能改**。

## 一句话怎么变成操作

`parse_intent()`([`backend/app/llm/intent.py`](../backend/app/llm/intent.py))**先在本地听,听不懂的才问模型**。

### 先在本地听

`answer_locally()` 几毫秒答完,答不了就返回 None,交给模型。三样东西各管一摊:

| 哪类话 | 例子 | 谁来答 |
|---|---|---|
| 说得明白的 | "剪刀在哪""拿了两节电池,顺便把卷尺放回工具箱" | [`llm/quick.py`](../backend/app/llm/quick.py) |
| 常见处境 | "我摔倒了""停电了""明天去露营" | [`llm/situations.py`](../backend/app/llm/situations.py),一百五十多种写成一张表 |
| 问某处有什么 | "药箱里有什么" | `needs.list_contents()` |

`quick.py` 把句子里的物品名、位置名、数量换成记号(`拿了QN,顺便把N放回L`),剩下的骨架必须**一个字不差**地对上某个
句型。有一个字解释不了的、名字对得上好几种的、能拆出两种意思的,一律返回 None:多等几秒没什么,猜错了要用户自己发现。
加句型就在那几条正则里加,加完跑 `python -m eval.run_local`,看有没有误接。

名字怎么认在 [`llm/lexicon.py`](../backend/app/llm/lexicon.py):库里的名称和别名、词典
([`knowledge.py`](../backend/app/knowledge.py),六百来样常见东西的叫法、分类、用途)里的同义词。
处境表里写的也是词典里的叫法,再到这个家的库里去找,家里没有的照实说。

一句话沾上好几种处境时:要打 120、119 的永远不丢;说得更具体的盖过笼统的("手扎了根刺"不算割伤);猫狗不舒服单独算,
人吃的药一样都不推荐;"出门""上班"太泛,没说别的才算。

模型连不上时再本地答一遍,放宽一点(`loose=True`):名字对得上好几种的列出来让人挑,实在听不懂但提到了库里某件东西的,
至少说它在哪;回答前面写明是按字面找的。吩咐做事、又没听懂的,不拿"在哪"糊弄,照实报错。

### 听不懂的问模型

先用正则分成两类(`needs.route()`),再分头处理:

| 哪类话 | 例子 | 怎么处理 | 给模型看什么 |
|---|---|---|---|
| 指挥仓库 | "把充电宝放进抽屉""卷尺在哪" | 通用解析 | 跟这句话沾边的几十条记录 |
| 说处境、问有什么能用 | "我摔倒了""我要骑车了""有哪些工具" | 推荐([`llm/needs.py`](../backend/app/llm/needs.py)) | 全部在库清单,按位置分组 |

正则拿不准时偏向推荐:那边的模型认出"这是条命令",话会交回通用解析,代价只是多问一次;反过来把处境话
交给通用解析,它会照着字面去凑,找出一堆不相干的东西。通用解析说没听懂、或者要找的东西落空,也会转去推荐
再问一次。**一句话最多调两次模型**。跟家里东西无关的闲聊只回一句话,不列东西。

### 为什么分成两条

两种话要的规则正好相反。指挥仓库要"认准是哪一件",拿不准就得停下来问;说处境一个物品名都没提,
关键词检索捞不到任何东西,必须把整份清单给模型看,规则是"挑得准、别凑数"。以前共用一段提示词,
还要先命中"需要/怎么/推荐"这类词才放开清单,"我摔倒了"不在词表里,模型只能对着空气编。

### 通用解析:只给沾边的

不把整个仓库 dump 给模型。检索打分在 [`services/inventory.py`](../backend/app/services/inventory.py)
的 `search_items()`,组装 prompt 在 [`services/summary.py`](../backend/app/services/summary.py),策略:

1. 中英混合分词器(2/3 字 CJK rolling shingle + ASCII 词)
2. 用 token 对所有物品的 `name / aliases / category / tags` 做 ILIKE OR 预筛
3. 加权打分:名称×3 / 别名×2.5 / 分类×1.2 / 标签×1.0 + 长度奖励
4. **多物品语句先按并列连接词切分**(顿号/逗号/"和""与""以及""还有""顺便"...),整句 +
   每个分段各自检索、按 id 去重合并(总量上限 40)。原因:长句整句检索时,句子里的多个
   物品会在 Top-N 里互相挤名额,库存一多某个物品就可能挤不进候选、LLM 拿不到它的 id
5. Top-30(极速模式 12)候选 + 完整位置树 + 最近 8 条流水(极速模式跳过) + 分类直方图 +
   **库存=0 的旧档案**(最多 15 件,只在补货场景给 LLM 当 `put_in` 目标,find/assist 不引用,
   避免"再买了两瓶水"新建重复档案)

### 推荐:先想该拿什么,再去清单里找

- 清单一个位置一行,每件只写编号、名称、别名、分类、标签和备注的前 24 个字;最多 1000 件(防提示词
  失控的闸)。用完的不列,推荐它等于没推荐
- 提示词要求模型分两步:先别看清单,想"换成我去办这件事会特地去拿哪几样"(`want`);再拿着每个
  `want` 去清单里对。先写 `want` 能挡住"看到什么就往上凑"
- 清单里没有的写成 `item_id=0`,接口里进 `missing[]`,界面照实说家里没有
- 模型给的编号和名称要对得上(`_verify_picks`):小模型会把甲的编号安到乙的名字上,这时以名称为准;
  名称也对不上的丢掉。东西在哪**不让模型说**,由程序查库补在话的后面
- 备注写得越清楚("防水创可贴""骑行用")推荐越准

### 改数据:出方案和执行是同一套

`plan_operations()` 给每条操作列出候选,并预选一个。逐条确认时,人在这份方案上改选;关了逐条确认、或者在
群机器人里,就照预选的做(`decisions_from_plan()`),**不另外再匹配一遍**。

以前是两套规则:说"把 7 号电池放进浴室柜子",方案里预选的是新建,直接执行却给"5 号电池"加了一件,还把它搬进了
浴室。哪些不能照预选直接做、必须先问人,也只在一处定:[`services/risk.py`](../backend/app/services/risk.py)
的 `undecided()`。

## 自动补全

[`services/enrich.py`](../backend/app/services/enrich.py) 给物品补分类、别名、用途标签,语音靠它们找东西:没写别名的
"创可贴",说"止血贴在哪"就找不到。

- **只填空着的**。名字、数量、价格、位置、备注一概不碰;`enriched_for` 记着给哪个名字补过,补过又被人删掉的不会再填回来
- 先查词典,词典不认识的每 10 件问一次模型。模型给的也要过一遍:分类和用途只能从给定的词里挑,别名不能和家里、词典里
  别的东西撞名,别名和用途再逐条问一遍对不对。药治什么只信词典,不问模型
- 拿不准就空着:空着只是不方便,填错了说"充电器"会找到充电宝。名字里没说是什么的("旧的""一包东西"),除非写了备注,
  不去问模型:小模型会照着同一批里的别的东西猜
- 新登记的(网页、语音、群机器人、导入)在**提交之后**排队,由一个后台线程慢慢补,不占用那次请求;以前登记的等人在
  物品页点「自动补全」
- 每次都写审计日志(`source=enrich`,同一批的 `_batch` 相同),「看自动补了什么」和撤销都靠它

## 项目结构

顶层目录:`backend/app`(FastAPI 后端)、`frontend/src`(Vue 3 前端源码)、
`deploy/`(仅镜像内用到的 nginx/supervisor/entrypoint 配置)、`docs/`(本目录)。
构建产物由根 `Dockerfile` 打进单一镜像,细节见 [`docs/deployment.md`](deployment.md)。

**不再维护逐文件的目录树** —— 之前这里是一棵 80+ 行的树,新增文件/组件后没人记得
回来同步,长期与代码脱节。改成下面两张一句话职责表:文件名会变、会加会删,
但"这个 router/service 是干什么的"这句话很少变,维护成本低很多。

### 后端 `routers/`(URL 前缀 → 职责)

| 文件 | 前缀 | 职责 |
|---|---|---|
| `items.py` | `/api/items`, `/api/transactions` | 物品 CRUD、CSV 导入导出、`/depleted` 待补充列表、单品流水;`recent_router` 挂同文件,给全局流水筛选 + `/pending-returns` 待归位 |
| `locations.py` | `/api/locations` | 位置树 CRUD(home / room / 容器 / 家具) |
| `voice.py` | `/api/voice` | `/intent`(解析/出方案)、`/apply`(执行确认过的方案) |
| `stt.py` | `/api/voice` | `/stt`(眼下由谁来认)、`/transcribe`(录音变成字)、`/heard`(只改错字) |
| `enrich.py` | `/api/enrich` | 自动补全:进度、现在就补、补过什么、撤销、给正在填的物品提建议 |
| `revise.py` | `/api/revise` | `/undo` 撤销一条流水、`/redirect` 撤销后改目标重做 |
| `settings.py` | `/api/settings` | 运行时配置读写(脱敏)、`/test-llm` 连通性测试 |
| `diag.py` | `/api/diag`, `/api/logs` | 诊断快照、后端日志增量拉取、前端日志上报 |
| `audit.py` | `/api/audit` | 审计日志查询(Git-blame 风格) |
| `dingtalk.py` | `/api/dingtalk` | 钉钉自定义机器人 inbound webhook(加签校验)+ liveness check |
| `backup.py` | `/api/backup` | WebDAV 备份配置、连通性测试、手动触发、备份列表/下载/删除、从远端或上传文件恢复 |

### 后端 `services/`(纯逻辑,不含路由)

| 文件 | 职责 |
|---|---|
| `inventory.py` | 物品/位置 CRUD 辅助 + 关键词搜索(CJK 分词器 + 加权打分,见上一节) |
| `summary.py` | 组装给 LLM 的上下文摘要(分段检索候选 + 位置树 + 流水 + 分类直方图) |
| `stt.py` | 进程内的语音识别(SenseVoice + sherpa-onnx):用到才加载,闲置半小时释放 |
| `heard.py` | 听错的字按库里的名字改回来,规则见 [voice 文档](voice.md#按家里的名字改错字) |
| `enrich.py` | 自动补分类、别名、标签,见上面「自动补全」 |
| `audit.py` | 审计日志 diff / log / serialize |
| `secrets.py` | 敏感字段脱敏(API key / token / 密码打码),`settings` 与 `backup` 路由共用 |
| `logbuffer.py` | 内存环形缓冲日志,供 `/api/logs` 增量拉取 |
| `telegram.py` | Telegram 长轮询 worker(关闭态挂在 `asyncio.Event` 上零唤醒,见下节) |
| `feishu.py` | 飞书 Stream Mode WebSocket supervisor(重连状态机 + 关闭态零唤醒,见下节) |
| `backup.py` | WebDAV 定时备份调度器(关闭态零唤醒)+ 备份包打包/加密/恢复,恢复后复用 `migrations.run_all` |
| `botflow.py` | 三个群机器人共用的一次消息处理:解析 → 判风险 → 直接做或先出方案 |
| `botfmt.py` | 把方案和结果渲染成纯文本群消息 |
| `pending.py` | 群机器人的待确认方案(进程内存 + 5 分钟失效,不落库) |
| `risk.py` | 判断一份方案要不要先问人:删档、没认准是哪件、位置有重名或没登记过、库里没有要新建。群里一次改 3 条或更多也先问 |

`llm/client.py` 是大模型 HTTP client(OpenAI 兼容 / Anthropic 两种接口,工具调用 + JSON 兜底),
`llm/intent.py` 是意图解析 + 出方案 + 执行,`llm/quick.py`、`situations.py`、`lexicon.py` 是不问模型的那部分,`llm/needs.py` 是按处境推荐和"某处有什么",`knowledge.py` 是词典,`migrations.py` 是启动与备份恢复共用的 SQLite 迁移(见「启动顺序」)。

### 前端 `frontend/src/`

界面是 5 个标签:语音 / 物品 / 空间 / 记录 / 设置,标签和小节写在 URL 的 hash 里
(`#tab=records&view=changes`),以前 9 个标签的旧链接由 `composables/useNav.js` 转到新位置。

| 目录 | 职责 |
|---|---|
| `components/` | Vue 单文件组件。`Scene3D.vue` 只负责把 props 送进 3D、把事件送出来 |
| `composables/` | 各页共用的逻辑:一次语音对话怎么走(`useVoiceSession`)、边录边认(`dictate`)、共享的物品/位置数据(`useInventoryStore`)、位置的增删改和撤销(`useLocationEdits`)、没摆过的家具画在哪(`autoLayout`)、家具目录(`furnishing`)、摆家具的规则(`placing`、`pieces`)、柜子分几层几格(`tiers`)、3D 画多细和要不要自己打开(`useScenePrefs`、`device`、`sceneGuard`)、动作的统一叫法(`actions`)、设置表单(`useSettingsForm`) |
| `scene3d/` | 3D 画面,不依赖 Vue。见下面「3D 是怎么画出来的」 |

同样不逐文件列举,每个文件开头一两行写着它管什么。

`placing`、`pieces`、`tiers`、`furnishing`、`sceneLayout` 这些纯计算的部分有单测:`npm test`(Node 自带的测试器,不用装东西)。
家具目录里的小图在 `public/furniture/`,是从 3D 模型拍下来的,改了家具模型或者目录之后跑一次 `npm run thumbs`(要有能用显卡的
Chrome;只重画几件:`npm run thumbs -- bookshelf,desk`)。

## 3D 是怎么画出来的

```
位置 + 物品 ──► autoLayout 补齐没摆过的位置 ──► stage 搭成一屋子东西 ──► viewer 决定看哪儿 ──► pipeline 画出来
                (2D 平面图用的是同一份)          rooms / furniture / goods        镜头、手势、拖动
```

| 文件 | 管什么 |
|---|---|
| `viewer.js` | 镜头、手势、标签,什么时候该画;对外只有 `createViewer()` 返回的那几个方法 |
| `arrange.js` | 在画面里摆家具:拖、转、升降、改大小,画面上的钮和数字 |
| `pipeline.js` | 完整画质的光和成像,用显卡:镜头动的时候直接画,停下来逐帧累积 |
| `lite.js` | 省电画质,给旧平板用,**完全不用显卡**:把场景交给另一个线程去算,算好的图贴回来。两边接口一样,`viewer.js` 开头二选一 |
| `lite.worker.js` / `raster.js` | 那个线程:前者管先画什么、什么时候交图,后者是用 CPU 画三角形的程序,不依赖任何库 |
| `light.js` | 光照预算和底色,两种画质共用 |
| `stage.js` | 位置和物品对应哪些模型,门的开合、墙的升降、谁该高亮、谁挡住了镜头 |
| `rooms.js` / `furniture/` | 房间(实体地面、有厚度的墙、踢脚线)和各种家具的建模函数 |
| `items.js` / `goods.js` | 按名字 → 别名 → 分类认出一件东西长什么样,摆进格子里 |
| `materials.js` / `labels.js` | 全场共用的十几种材质;所有字画在一张画布上再印到东西上 |

**真实感主要靠光。** 太阳有大小(影子近处实、远处虚),天空从四面八方照下来(柜子底下、墙角自然变暗)。
这两样实时算很贵,但家具一动不动,所以镜头停下后每一帧只算一个太阳位置和一个天空方向,64 帧
(平板和手机 48 帧)取平均。每一帧的开销和普通阴影没区别。镜头动的时候用一次成像的近似画面,停下后
淡入累积的结果。

**省电画质**一点都不碰 WebGL。v1.0.1 试过只把 WebGL 用得省一点(显存从近 200 MB 压到 55 MB),第 6 代 iPad
上照样整页没反应,当时怀疑是显卡那边卡住了。后来真机接 USB 拉 Jetsam 日志、挂网页检查器才查出真凶:
`items.js` 的 `stock()` 算空余区间时 `free = free.flatMap(...)` 没丢掉空段,某箱子里有 24 件带
`pos_x`/`pos_z` 的物品(25 个副本)直接滚出 2^25 个区间数组,把 `WebContent` 堆内存冲到 1450 MB 强杀
(`WebKit.GPU` 全程只有 13–34 MB)。修好后在 iPad 第 6 代 (iPadOS 17.7.12) 上**省电画质和完整画质都能
正常打开**; 省电画质首帧不到 1 秒、不占显存, 仍继续作为旧设备的默认档。它另开一个线程用 CPU 算:

1. 主线程照旧搭场景、管镜头和点选,每次要画时把变了的零件、镜头发给线程(`lite.js` 的 `gather()`)。
2. 线程先算每个像素看到的是哪个三角形,再逐个像素上色(花纹、太阳影子、顶点色里的遮蔽)。镜头在动时一遍就
   交差,太慢就自己降分辨率;停下来先错开画几遍去掉锯齿,再像完整画质那样换着太阳位置和天空方向攒 16 份光。
3. 主线程只管 `putImageData`。线程再慢,按钮照样点得动;20 秒没回话就当它没了,重开一个。

算图要几十毫秒,贴出来的总是片刻之前的样子,所以标签和把手按 `seen`(那幅图的镜头)摆,不按眼下的镜头。
开着 3D 比没开多占约 140 MB,显存一点不用。只有颜色贴图用缩小的(`tex/small/`)。

`raster.js` 里的循环都拆得很小(像素一行调用一次、顶点和三角形一件调用一次),**不要合并成大循环**:WebKit 的
JIT 会卡在换档的半路上,同一段代码慢十倍,而且不会自己好。Chrome 里看不出来,要用 WebKit 量。

两种画质的材质不一样,中途换不了,切画质就是整个 `viewer` 重建。

**贴图**在 `scene3d/tex/`,都是 CC0,来源写在 `materials.js` 开头。木头、布、大理石只取纹理,颜色走顶点色,
所以一种材质能染成各种颜色;顶点色的第四个分量是遮蔽(柜子里面、桌子底下暗一点),不另占贴图。

**角度约定**:平面图和 3D 一致,`rot=0` 时家具正面朝画面下方(+z),90 朝左,180 朝上,270 朝右。
层数从下往上数,第 1 层是最下面那层;格子从左往右数。

### 在画面里摆家具

规则都在 [`composables/placing.js`](../frontend/src/composables/placing.js),只算不画,可以单测:该贴哪面墙、和谁对齐、离四周多远、
撞没撞上、抬到多高、一面拉到哪。`arrange.js` 只管手指和画面。几处要留意的:

- 规则里说的一件家具(piece)是**看到的样子**:底面中心的世界坐标、正面朝哪、站在正面看的宽深高。数据里的坐标是相对上级的,
  还可能没设过朝向、由程序自动转过身。拖的时候不管这些,松手时一次换算成要存的(`asStored`)
- 拿起来那一下不能跳:记住手指离它的底面(挂着的是背面,柜子里的是那一格的口子)差多少像素,拖的时候一直差这么多
- 挡住视线的墙会放倒,摆放时视线也要穿过放倒的墙,不然东西会贴到看不见的墙上去
- 从目录里拖出来的,先当成一件编号 -1 的临时家具画出来,由同一套拖动接着走;松手才存,拖出画面或者按 Esc 就当没拖过
- 平面图和 3D 用同一套规则,结果一样

## 数据模型要点

- **Location** 是无限深度的树。`kind` 区分行为(`home` / `room` / `cabinet` / ...);`parent_id IS NULL` 是根。
- **顶层"家"**(`kind='home'`)是逻辑分组,3D 里不画东西。同一台 NAS 可以管多个家(我家 / 老家 / 父母家),在空间页切换看哪一个;语音页点到别家的东西时会自己切过去。
- **`Location.geometry`** 是可选的摆放信息(坐标、尺寸、角度、层数、第几层第几格、房间的墙角)。没有也能画:`autoLayout`
  会给一个确定的临时排布,只算不存;`geometry.plain` 表示用户亲手选了"收纳箱/其他",不再按名字猜它是什么家具。
  家具正面朝哪,没设过的由程序看它背靠哪面墙来定(只影响怎么画,不改数据);亲手转过的,把那一刻比 `rot` 多转的
  度数记进 `geometry.faced`,以后一直照它画。
- **`geometry.tiers`** 是自己定过的分层,自下而上每层 `{h, cols, front}`:多高(米)、隔成几格、`open` / `door` / `glass` / `drawer`。
  和默认样子没差别时不存;存的时候 `levels` 一起写成层数,旧版本只认 `levels`,照样读得了。
- 放在柜子里的东西记 `level`(第几层)和 `slot`:隔成几格的层是**第几格**,没隔开的层是**左起第几个**。左右一律是站在柜子正面看的。
- **Item.location_id** 指向叶子(可以是房间、收纳箱、抽屉的某一层等)。
- **Transaction** 记录每次 `take_out / put_in / consume / adjust / move`(取出 / 放入 / 用完 / 盘点 / 挪动),可追溯。
  `from_quantity` / `from_location_id` 是操作之前的数量和位置(位置为 0 = 当时没登记),撤销照着还;加这两列
  之前的老流水是空的。
- **AuditLog** 记录所有 mutation 的 before/after diff,字段级。

## 启动顺序

容器级(`deploy/entrypoint.sh` → `deploy/supervisord.conf`):

1. `/app/data/certs` 里已有 `ca.key` + `ca.crt` 就**直接复用**,没有才生成 —— iPad 上装过的信任靠这个不失效
2. 按当前 `LAN_IP` 重签服务器证书(SAN 里带上局域网 IP),把 `ca.crt` 拷到 web 根目录供下载
3. `exec supervisord`:`backend` (priority 10) 比 `nginx` (priority 20) 先 spawn,但 supervisord 不等前一个就绪,所以后端 bind 8000 之前 `/api` 会有几秒 502(静态页正常);任一进程挂了自动重拉

后端进程内(`backend/app/main.py`):

4. `Base.metadata.create_all` — SQLAlchemy 建表
5. `migrations.run_all(engine)`([`backend/app/migrations.py`](../backend/app/migrations.py),启动与
   WebDAV 备份恢复共用同一套逻辑):
   - `ensure_columns()` — SQLite ALTER 补缺失列(`geometry` / `uuid` / `pos_x` / `pos_z` / `from_quantity` / `from_location_id` / `enriched_for`)、回填 UUID
   - `ensure_indexes()` — 补 `transactions` 按 `item_id` / `location_id` 的索引(老库建表时没有)
   - `migrate_to_home()` — 一次性数据迁移:无 `kind='home'` 但有 root 位置时,创建"我家"并把所有 root 改 parent
6. FastAPI 启动钩子:`telegram.start()` + `feishu.start()` + `backup.start()` 各起一个异步常驻任务
   (功能是否开启不影响任务是否创建,见下面「三个后台循环关闭态零唤醒」)

## 性能与功耗设计取舍

以下两处是最容易被"顺手优化"掉的地方 —— 写在这里说明**为什么**,免得以后有人看不懂就把它改回
简单但费电的写法。

### 3D 按需渲染,而不是常驻 RAF

`Scene3D.vue` 同时被语音页和空间页各实例化一份,iPad 又经常整天亮着。常驻
`requestAnimationFrame` 的话,两个 3D 场景空转就是整个项目最大的功耗源。

[`viewer.js`](../frontend/src/scene3d/viewer.js) 只有 `frame()` 一个循环,画完这一帧后问一句
"还有没有事":镜头动过、门还在开、动画没走完、光线没累积完、高亮还在闪。都没有就停,一帧也不多画。
三个门禁(页面可见 / 容器在视口里 / 没被 keep-alive 换出)任一关闭时 `canRender()` 为 false,
`wake()` 直接不生效。

改这段代码前要知道的几件事:

1. **所有改动都要经过 `wake()`**。只改了模型、可见性却不叫 `wake()`,当时循环多半已经停了,改动
   永远不会画出来,看着像没生效。会影响光照的改动还要置 `dirty`,否则新东西会叠在旧的累积结果上。
2. **`inLoop` 挡重入**:`controls.update()` 返回前会**同步**派发 `change` 事件,而 `frame()` 一开头就把
   `raf` 置 0。不挡的话,`change` 里的 `wake()` 会在同一帧里再排一次,而且越排越多,`stop()` 也取消不掉。
3. **镜头动没动自己比**:滚轮和手势会在循环外直接改镜头,所以每一帧拿镜头矩阵和上一帧比,不信
   `controls.update()` 的返回值。
4. **刷新数据用指纹比,不用 deep watch**:`Scene3D.vue` 把 3D 用得到的字段拼成一个字符串,没变就不重建。
   拿回同样的数据时画面不会闪,镜头也不会跳回去。

### 旧平板扛不住 3D 时怎么退

内存不够时,系统要么收走画布(3D 剩一块白),要么把整个页面关掉再重开。两种都当成会发生的事来处理,
目标是 3D 可以没有,别的功能不能跟着没了:

1. **先挑画法**([`device.js`](../frontend/src/composables/device.js)):旧设备默认省电画质,而且等人点了才打开
   3D。苹果不告诉网页是哪一代 iPad,只能看屏幕:长边 1080 点以内的都当旧的。用户自己改过的设置优先。
2. **没有 WebGL 也能画**(`Scene3D.vue` 的 `open`):完整画质建不起来就自动换成省电的,它用不着显卡。
3. **头一回搭屋子分成小块做**(`viewer.js` 的 `load`):一口气做完旧平板会整页一两秒点不动。
4. **画到一半停了**(`Scene3D.vue` 的 `onLost`:画布被收走、算图的线程崩了或者不回话):整个 `viewer` 扔掉重建,
   镜头和正在看的东西接着来。不用 three 自带的恢复:它让浏览器把上下文原样还回来,显存还是不够,就成了还
   一次、垮一次。切到别的应用时停的不算;眼前停的,完整画质换成省电的,省电的再试一次,还不行就等人点。
5. **整个页面被关掉或者卡死**([`sceneGuard.js`](../frontend/src/composables/sceneGuard.js)):页面来不及说一声就
   没了,所以开画**之前**先在本机记一笔走到哪一步,稳稳画了几秒再擦掉。下次打开时还在,就知道上次栽在这儿,
   降一档,并把停在哪一步写进日志。等了 8 秒还没见着画面、自己刷新的也算。
6. **平板和手机同时只留一个画面**(`useScenePrefs.js` 的 `sceneCare`):另一页要画的时候,这一页的先让出来。

出了问题先看「设置 › 诊断」的日志,搜「3D」:打开花了多久、为什么停的、上次停在哪一步都在里面。

### Telegram / 飞书 / 备份三个后台循环:关闭态零唤醒

`services/telegram.py`、`services/feishu.py`、`services/backup.py` 各有一个常驻
`asyncio` 循环。功能关闭(或飞书/备份处于不需要动作的状态)时,循环不再周期性
`wait_for(..., timeout=N)` 空醒检查配置,而是无 timeout 挂在 `asyncio.Event` 上 ——
只有 [`routers/settings.py`](../backend/app/routers/settings.py) 的 PATCH(或备份的
`reload()`)调用 `.set()` 才会唤醒它。开启态的节奏不变:Telegram 长轮询 `timeout=25`,
飞书 supervisor 巡检间隔 `POLL_INTERVAL_S=15`,备份调度器 60s 一次心跳。

`start()` 里那个 `asyncio.Event()` **只在真正新建 task 的分支里创建**,不会跨调用复用
旧对象 —— 沿用旧 Event 可能绑在上一个(已经关闭的)event loop 上,下次 `.wait()`
会抛 `RuntimeError: got Future attached to a different loop`(测试里每个用例都是独立的
`asyncio.run()`,这个坑很容易在测试里先暴露出来)。
