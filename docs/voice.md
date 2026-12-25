# 语音、LLM 与 iOS 注意事项

## 一次对话怎么走

`idle → command → confirm-text → processing → confirm-action → speaking → idle`

流程在 [`useVoiceSession.js`](../frontend/src/composables/useVoiceSession.js),听和念的底层在
[`useVoice.js`](../frontend/src/composables/useVoice.js),边录边认、判断说没说完在
[`dictate.js`](../frontend/src/composables/dictate.js)。每开始一步都领一个号,中途停下或换了一句,
旧的那一步对不上号就自己收手,不会晚到一步再把界面改回去。

大按钮只有三种意思:空闲时是"开始说话",正在听时是"说完了",其余时候是"停止"。打字走同一条路,
只是跳过第 1–3 步。

1. **唤醒词**(可选,语音页勾上「听到"小库"就开始」)
   - 浏览器语音识别持续听着,**只检查唤醒词**(只看定下来的文字、只留最近 80 字、不调模型),很省电
   - 听到任一唤醒词就停掉持续识别(iOS Safari 不能两路同时开)。后面直接跟着话的,拿来就用;
     只叫了名字的,念一声"请说"再听
2. **听**(谁来认见下面「把声音变成字」)
   - **本机识别**:边录边认,说着话字就出来。安静 0.7 秒算说完;听着像没说完的("把充电宝…""拿了两个…"
     "药箱里…")等 1.3 秒。停顿 0.26 秒时先把到这儿为止的送去认,多半就是整句,等确定说完时结果已经回来了
   - **Whisper**:没有实时字幕,看不出说没说完,安静 1.2 秒才把整段交出去
   - **浏览器自带的**:说完它自己停
   - 都一样的:一直没开口 8 秒收,开了口最多听 20 秒。响度比屋里最安静的时候高出一截才算在说话,风扇一直转着
     也不碍事。听完麦克风就关,开着唤醒词的例外
3. **听得对不对** *默认关闭,「听完先问我听得对不对」可开*
   - 念出"你说的是……",同时听回答:说"确定 / 对 / 好 / 行"算同意,"取消 / 不对 / 算了"算不要,
     再叫一次唤醒词是重说。按钮一样能点。先判否定再判肯定,因为"不对""不行"里都含着肯定的字
   - **30 秒没人理就自己发出去**(只有这一步会,要不要改数据那一步不会)
   - 以前默认开,是因为 Whisper small 常听错。从旧版本升级上来时会自动关掉一次,想要再打开就行
4. **听懂**:先在本地听,听不懂的才问模型,见
   [架构文档「一句话怎么变成操作」](architecture.md#一句话怎么变成操作)
   - 指挥仓库的,出操作;一句话里几件东西、几种动作可以混着说("我用完了洗手液,拿了螺丝刀和卷尺")
   - **说处境也行**:"我摔倒了""我要骑车了",从在库清单里挑现在该拿的,按"要解决什么"分组列出来,
     3D 里一起高亮。家里没有的照实说没有,不拿别的凑数
   - 问某处有什么("药箱里有什么")直接查库
   - 本地答的不是你要的,点「让 AI 再想想」,同一句话交给模型重来
5. **改数据之前逐条确认** *默认开启,「改库存前让我逐条确认」可关*
   - 会改数据的(取出 / 放入 / 用完 / 新建 / 删除)**一个字都不先写库**,后端只返回 `stage="plan"` 的方案
   - 每条列出做什么、几件、记到哪件物品上(可以改选,也可以新建)、放在哪,还能单独跳过。
     在屏幕上点,不做口头确认
   - **名字相近时默认建新物品**。说"存入洗发水"而库里只有"洗手液"时预选"新建洗发水",
     洗手液只列在下面 —— 模糊匹配自动加库存是误操作的头号来源
   - **放到别处是挪动,不是多了一件**,见下面[「放到」算挪动还是算存入](#放到算挪动还是算存入)
   - 点执行后 `POST /api/voice/apply` **单事务**执行,要么全成要么全不动
   - 查东西、推荐是只读的,不受影响
   - 关掉以后,说得清楚的直接执行。要人拿主意的照样出方案:删除、没认准是哪件、位置有重名或没登记过、
     库里没有要新建
6. **把握低时问一句** *「把握低于 N% 时先问我」,默认 50%,只在关掉上一条时起作用*
   - 模型自报的 `confidence` 低于这个数、又要改数据时,先不动,念出"是要……吗",口头或按钮回答都行
   - 同意了就照刚才问的那样做,不再问一次模型
7. **念回答**:设置里的「把回答念出来」管所有设备,语音页的「念出回答」只管这一台

群机器人不走上面这套,也不看第 5 条的开关,见 [群机器人](bots/README.md#通用行为)。

语音页「可以这样说」里的几句,点一下等于说一句。默认按家里现有的东西自动出;点「自定义」能增删、排序,最多 30 句
(每句 60 字),存在 `voice.phrases` 里,所有设备一样。清空就回到自动出。

### 「放到」算挪动还是算存入

库里已经有这件东西时,看话里怎么说:

| 说的话 | 怎么记 |
|---|---|
| "把充电宝放到书桌""行李箱搬到阳台了",没说几件 | **挪动**:换个位置,件数不变 |
| 东西本来就在那儿 | 直接回答"本来就在",不写库,也不用确认。记在书桌上的,说"放回书房"也算本来就在 |
| 之前说过拿走、还没还的 | 放回拿走的那几件;说了几件就按说的。家里还有同样的,方案里会写明为什么件数加了 |
| "又买了三包抽纸""给药箱添了两盒创可贴" | 存入,加上这几件。没说放哪就还在老地方 |
| "把两把雨伞放到阳台",说了几件,和库里的不一样多 | 存入,加上这几件 |
| "把牛奶放进冰箱",越用越少的东西,冰箱里本来就有 | 存入,当成新买的 |

方案里「件数」空着就是不变,填上数字就改成存入。

一条记录只有一个位置。3 把雨伞想分两处放,得在方案里改选「新建」,让阳台那几把单独成一条。

## 把声音变成字

「设置 → 语音 → 把话变成文字」里选:

| 选项 | 在哪儿认 | 说明 |
|---|---|---|
| **自动**(默认) | 本机 → Whisper → 浏览器 | 按这个顺序,用得了哪个用哪个 |
| **本机识别** | `storage-app` 容器里 | SenseVoice(int8,229 MB)打在镜像里,不用联网。用到才加载(不到 1 秒),占 300 MB 左右内存,半小时没人说话就放掉 |
| **自己的 Whisper 服务** | `storage-whisper` 容器 | 要带 `--whisper` 启动,一句话要等几秒,常驻 1~2 GB 内存。有了本机识别,一般不需要它了 |
| **浏览器自带的** | 浏览器厂商的云端 | 要联网 |

引擎的代码在 [`services/stt.py`](../backend/app/services/stt.py)。装不上 `sherpa-onnx`、模型文件不在时后端照常工作,
选项下面和「设置 → 诊断」里会写明为什么用不了。

### 按家里的名字改错字

认出来的字还要过一道 [`services/heard.py`](../backend/app/services/heard.py):"卷池在哪"→"卷尺在哪","洗树柜"→"洗漱柜",
"吕雷他定片"→"氯雷他定片"。名字认对以后,旁边说不通的小字也跟着改("药箱里又什么"→"药箱里有什么")。
宁可不改,不能改错,同时过三关才动:

1. 读音和库里某个名字一样,或者只差声调、平翘舌、前后鼻音、n/l、f/h
2. 听到的字跟旁边的字不成词(成词说明没听错)
3. 三个字以内的名字,只在该放名字的地方改("把…""拿了…""…在哪")

界面上显示的是改过的,原来听到的在接口的 `heard` 里。

### 测过的数

开发机(i9-11900K)上的数,NAS 会慢一些;录音是合成的,不是真人:

| | SenseVoice + 改错字 | Whisper small |
|---|---|---|
| 清晰,名字认对 | 235 / 244 | 10 / 30 |
| 清晰,整句一字不差 | 153 / 180 句 | 3 / 20 句 |
| 很吵,名字认对 | 126 / 244 | 2 / 30 |
| 认一句话(限 2 核) | 79 毫秒(中位) | 926 毫秒(中位) |

改错字没有把哪句改坏;另拿 2 万句日常对话和 1.5 万句语音助手指令试过,没有一句被误改。旁边开着电视、有别人在说话时,
会把那些话也当成是对它说的。

## LLM 接入(完全可配置)

- 两种接口格式,在「设置 → AI 模型 → 高级」里切换:
  - **OpenAI 兼容**(默认): 任何提供 `/v1/chat/completions` 的服务都行
  - **Anthropic (Claude)**: `/v1/messages`,支持 Claude 官方 API 和 **cc-trans 反代**(API Key 填 `cct-...` 客户端令牌,Base URL 填 cc-trans 地址如 `http://host.docker.internal:8787`)
- 内置预设:**OpenAI / 硅基流动 / DeepSeek / Ollama / 智谱 GLM / Claude 官方 / cc-trans**
- 运行时改 `base_url` + `api_format` + `api_key` + `model` + `temperature` + `timeout` + `max_tokens` +
  `thinking` + `effort`,**无需重启**
  - `thinking` = 空 / `disabled` / `adaptive`(只有 Claude 有)。`disabled` 在 OpenAI 格式下也管用,给 qwen3、DeepSeek、GLM
    这类会先想一遍的模型用:各家的关法一起带上,不认的服务会自动去掉再问一次
  - `effort` 只有 Claude 有,空 / `low` / `medium` / `high` / `xhigh` / `max`
  - 留空就是不传,兼容不认这两项的老模型(如 Haiku 4.5)
- 自动用工具调用(OpenAI `tool_calls` / Anthropic `tool_use`),模型不支持时降级为 JSON 模式
- 「测试连接」一键验证;改了没保存的,按钮会变成「保存并测试」

### max_tokens 别调小

带思考的模型(Claude Opus/Sonnet)光 thinking 就吃掉大半输出预算,4 个物品的批量操作
实测要 490~550 output tokens。512 时会被截断,而截断的 `tool_use` input 是半截 JSON,
`operations` 整个变空 —— 用户说了四件事后端一件都没收到,却仍按"成功"往下走。
**这就是多物品操作不准的头号原因。**

| 语句 | max_tokens | stop_reason | operations |
|---|---|---|---|
| 把手表、铅笔、橡皮、订书机、计算器放进书桌1 | 512 | **max_tokens** | 5(侥幸完整) |
| 我用完了洗手液, 拿了螺丝刀和卷尺, 把两个充电器放回书桌1 | 512 | **max_tokens** | **0(全丢)** |
| 同上 | 2048 | tool_use | 4(全对) |

现在:默认 4096(上限 16384,界面上叫「回答长度上限」,下限 2048);已存在的 `config.json` 里低于 2048
的值**载入时自动抬到 4096**(只改默认值对现有配置无效);`client.py` 检查
`stop_reason`/`finish_reason`,截断就用 4 倍预算自动重试一次。

### 加速 Tips

- **说得直白一点**:"剪刀在哪""拿了两节电池""把卷尺放回工具箱"这类话在本地听懂,不用等模型
- **关掉思考**:「AI 模型 → 高级」里把「思考方式」选成"关闭",Claude 类模型再把「投入程度」选 low
- **极速模式**:「AI 模型 → 高级」里勾上,提示词更短、给模型看的物品更少。物品多时会认得没那么准
- **轻量模型**: glm-4-flash / qwen2.5-7b-instruct / siliconflow 上的 Qwen 系列。说处境的那类话要一点常识,
  太小的模型会漏拿或者多拿(8B 的模型实测 20 句里只有 11 句挑得一件不差)
- **别打开「听完先问我听得对不对」**,每句话都要多一个来回
- **关掉「把回答念出来」**省掉念的时间

## 准确度评测台 (`backend/eval/`)

67 条标注语句,跑 `parse_intent` + `plan_operations`,按分类出准确率。不落库(每条一份内存 sqlite)。
两份夹具库存:

- **易混对**(47 条用它):充电宝/充电器、洗手液/洗发水、螺丝刀/螺丝、两处都有的电池、库存为 0 的抽纸。
  逐条比对意图 / 操作条数 / 每条落点 / 数量 / 位置
- **一个住了几年的家**(`tests/_household.py`,一百来件东西,给 `need` 那 20 条说处境的话用):每条标了
  哪些必须推荐、哪些推荐了也行,漏一件或者多一件都算不过

`backend/tests` 和 `backend/eval` **不进镜像**(`Dockerfile` 只 `COPY backend/app`),必须把源码
bind mount 进去跑;镜像名不是 `docker-compose.yml` 里的 `container_name: storage-app`,而是
`build: .` 那个 service (`app`) 编译出来的 `repo_git-app`(`docker compose images` 可核实,
项目目录名不同则前缀会变):

```bash
docker run --rm -v "$PWD/backend:/src" -w /src \
  -e CONFIG_PATH=/tmp/eval-config.json repo_git-app python -m eval.run_eval

python -m eval.run_eval --replay              # 离线回放录好的 cassette (CI 用这条)
python -m eval.run_eval --compare             # max_tokens 512 vs 4096 对比
python -m eval.run_eval --only multi,mixed    # 只跑最难的两类
python -m eval.run_eval --case mixed-4        # 只跑一条, 调 prompt 时用
```

换了模型、想知道**它**准不准,用 `--live`:拿设置里正在用的那份配置跑,不录音。

```bash
docker run --rm -v "$PWD/backend:/src" -v "$PWD/data/config.json:/tmp/config.json:ro" -w /src \
  -e CONFIG_PATH=/tmp/config.json repo_git-app python -m eval.run_eval --live --only need
```

本地听懂的那部分单独考,不联网、不要 key,几秒钟跑完:

```bash
python -m eval.run_local              # 457 句标注 (eval/local_cases.py): 该接的接住了几句、对了几句、不该接的误接几句
python -m eval.run_local -q           # 只看合计
```

自动补全的考题在 `eval/enrich_names.py`(一百多个真实叫法,标着该是什么分类、哪些该空着)。

分类:`need`(说处境)、`single / multi / mixed`(一件 / 几件 / 几种动作混着)、`confusable`(名字像)、
`force_new / forcenew_multi`(点名要新建)、`restock / absent`(补货 / 库里没有)、`ambiguous / locambig`
(物品重名 / 位置重名)、`negation / quantifier`(否定 / 数量)、`delete`、`readonly`、`apply`(确认之后库里对不对)。

第一次跑会把真实响应录进 `eval/cassettes/`,之后 `--replay` 离线复现同一份结果 ——
模型参数钉在 `eval/eval_config.json` 里,不跟着 `data/config.json` 飘,否则 cassette 全 miss。
标着 `unrecorded` 的还没有录音(`need` 全部,加 `read-assist`),回放时单独列出来,不计入准确率;
配好密钥不带 `--replay` 跑一遍就补上了。

单元测试(不联网、不要 key):

```bash
docker run --rm -v "$PWD/backend:/src" -w /src/tests repo_git-app python -m unittest discover -s .
```

## iOS / iPad 注意事项

- **语音必须 HTTPS**:`getUserMedia` 和 `SpeechRecognition` 要求 secure context。这是 8443 HTTPS 端口存在的全部理由;不用语音时走 8080 HTTP 即可,没有证书弹窗。
- **首次需用户手势**:Safari 第一次访问页面时麦克风权限要点击触发(点大麦克风按钮即可)
- **AudioContext 必须在手势同帧内 resume**:`useAudioMeter.js` 已经处理 — 同步构造 ctx + 立刻 resume,避免 await 后掉出手势栈
- **iPad RMS 显示问题**:频域分析器在 iPad 上被自动增益压成 0,我们用时域 `getByteTimeDomainData` 计算真实响度。touch/click/visibilitychange 也会重新 resume AudioContext。
- **录音不用浏览器识别**:本机识别和 Whisper 只要麦克风,不依赖 Safari 的 Web Speech API。选了"浏览器自带的"、或者开着唤醒词时才用它,那时 Apple 在云端识别中文,iPad 要能联外网
- **iOS Safari 不擅长长 continuous SR**:本项目的设计已经规避了这个问题 —— 持续监听只为唤醒词、识别一旦命中就立即换成单次 SR
- **更专业的离线唤醒**(可选):接入 Picovoice Porcupine 即可,本仓库不默认集成(需个人 access key)
