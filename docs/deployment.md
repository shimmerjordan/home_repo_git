# 部署、配置、故障排查

## 部署

两种方式,数据目录和端口完全一样,随时可以互换。

### A. 用发布的镜像(推荐,不编译)

```bash
mkdir -p voice-storage && cd voice-storage
curl -fLO https://github.com/shimmerjordan/home_repo_git/releases/latest/download/compose.yml
printf 'LAN_HOSTS=%s\n' "$(hostname).local" > .env
docker compose up -d
```

Release 页那份 `compose.yml` 的 `image` **钉死版本号**(发布流水线用 `sed` 把仓库根目录
[`docker-compose.yml`](../docker-compose.yml) 里的 `build: .` 换成带版本号的 `image:`
生成,见 `.github/workflows/release.yml`),所以下次 `up -d` 不会莫名换版本。升级 = 改
`image` 那一行或重新下新版本的文件,然后 `up -d`。

`image` 那行没变但远端同名 tag 被重推过(或你钉的是 `:latest`)时,`up -d` 不会去拉 ——
`pull_policy: missing` 只在本地没有镜像时才拉。这种情况要显式刷新:
`docker compose pull && docker compose up -d`。

语音识别**不用另外装**:模型就在镜像里(镜像约 640 MB,模型占 229 MB),声音不出家门,一句话零点几秒。没有 AVX 的老 CPU
也能跑,只是慢一些;说话时多占 300 MB 左右内存,半小时没人说话就还回去。「设置 → 诊断」的"语音识别"一行写着眼下是谁在认。

以前的 Whisper 服务还留着,已经在用的不受影响:`docker compose --profile whisper up -d`(镜像约 2GB,`ASR_MODEL=small`
吃 1~2G 内存)。本机识别能用的时候用不着它,可以不启动,省下这些内存。

### `.env` 变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `LAN_HOSTS` | 空 | 写进证书 SAN 的地址,IPv4 或主机名皆可,空格/逗号分隔多个。**NAS 上优先用主机名**(如 `nas.local`):IP 是 DHCP 发的会变,mDNS 名字不会 |
| `LAN_IP` | 空 | 同上,`LAN_HOSTS` 的旧名字。`start.sh` 自动探测本机 IP 填这个 |
| `HTTP_PORT` | `8080` | HTTP 端口 |
| `APP_PORT` | `8443` | HTTPS 端口 |
| `TZ` | `Asia/Shanghai` | 时区 |
| `AUTH_DISABLED` | `0` | 设 `1` = 不用登录(只在家里局域网用时),见下面「登录」 |
| `TRUST_PROXY` | `0` | 外面还有一层自己的反代时设 `1`,登录限流按真实来源分开算 |

### 登录

默认账号 `admin`、口令 `admin`,**第一次登录会要求换掉**(至少 8 位),换掉之前别的接口都用不了。

- 改口令、退出:设置 › 账号。改口令后别的设备要重新登录
- 一直在用就一直续,闲置 90 天才要重输
- 忘了口令:删掉 `data/auth.json`,马上回到 admin/admin(之前的会话一并作废),不用重启
- 同一来源 5 分钟内输错 5 次、所有来源 10 分钟内合计输错 50 次,就暂时不让登录(已经登录的设备不受影响)
- 除了健康检查、登录接口和钉钉回调,后端接口一律要登录;网页本身的静态文件不挡
- 钉钉回调靠加签校验:开着登录时**必须**配加签密钥,否则回调一律拒绝
- 只在家里局域网用、不想登录:`.env` 里写 `AUTH_DISABLED=1`

命令行查诊断接口要先登录拿 cookie(本文后面的 `curl -b /tmp/c …` 都是指它):

```bash
curl -s -c /tmp/c -H 'Content-Type: application/json' -d '{"username":"admin","password":"你的口令"}' http://127.0.0.1:8080/api/auth/login
curl -s -b /tmp/c http://127.0.0.1:8080/api/diag
```

### 放到公网上

**先登录把初始口令换掉,再开公网访问**:初始口令人人都知道,谁先到谁改。

- 外层必须是 HTTPS(口令随请求体发送)
- `.env` 里写 `TRUST_PROXY=1`,登录限流才按真实来源分开算
- 自己的 nginx 反代要覆盖来访者自带的转发头:

  ```nginx
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header X-Forwarded-Proto $scheme;
  client_max_body_size 25m;
  proxy_read_timeout 300s;
  ```

- 用 Cloudflare Tunnel 的话,ingress 直接指到 `http://127.0.0.1:8080`。接口响应已带 `Cache-Control: no-store`,不要给这个域名加 “Cache Everything” 规则

### 换服务器

设置 → 备份 → 「换服务器」:旧机器**导出全部数据**,新机器**导入全部数据**,库存、设置、口令、
根证书一起搬,步骤见[备份文档](backup.md#换服务器整机导出与导入)。直接整个拷 `data/` 目录也行(先停容器)。

### B. 从源码编译

```bash
./start.sh              # 启动 (后台)
./start.sh --whisper    # 另外起一个 Whisper (本机识别用不了时才需要)
./start.sh stop|restart|logs|ps
APP_PORT=9443 HTTP_PORT=8090 ./start.sh    # 改端口
PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple ./start.sh    # 国内构建时换 pip 源
```

`LAN_IP` 由 `start.sh` 自动探测。**改了前端也要重建镜像** —— dist 是在镜像里 build 的。

第一次构建会下载语音模型(先试 huggingface.co,不通就换 hf-mirror.com),下完核对校验和;两边都下不来构建会直接失败,
不会悄悄做出一个没有语音识别的镜像。这一层排在依赖前面,以后改代码、升依赖都不用重下。

## 从"前后端两个容器"迁过来

老版本跑 `storage-frontend` + `storage-backend`。**数据、配置、设置全部原样复用,不需要导出导入** ——
它们本来就都在宿主机的 `./data` 里,新容器挂的是同一个目录。

```bash
cd <原来放 docker-compose.yml 的目录>
sudo tar czf ../data-backup-$(date +%F).tgz data    # 保险
docker compose down --remove-orphans                # 停掉旧的两个容器
```

然后按上面 A 或 B 起新的:

- **走 A(镜像)**:把 `compose.yml` 放到**和 `data/` 同级**,`up -d`。同级是硬要求,
  `./data:/app/data` 才挂得上同一份数据
- **走 B(源码)**:`git pull && ./start.sh`,`start.sh` 自带 `--remove-orphans`,旧容器会被清掉

会变的只有两件事,启动日志里各打一行说明,其余配置一个字不动:

- `llm.max_tokens` 低于 2048 会被抬到 4096(太小会截断 AI 输出,多物品操作整批丢失)
- 「听完先问我听得对不对」会关掉一次。以前识别慢又常听错,每句都念一遍等人点头;现在多出来的等待不值得了。想要的在
  「设置 → 语音」里再打开,以后不会再动它

不变的:端口 8080/8443、`data/` 布局、`data/certs` 里的本地 CA ——
**iPad 上装过的证书继续有效**。

验证:

```bash
docker compose ps                              # storage-app 应为 healthy
curl -s -b /tmp/c localhost:8080/api/diag | head -c 300  # 物品/位置/流水条数应与迁移前一致(要先登录,见「登录」)
```

旧镜像可以清了:`docker image prune`。

## 端口与容器

| 服务 | 容器 | 容器内 | 对外 |
|---|---|---|---|
| nginx HTTP | `storage-app` | 80 | `${HTTP_PORT:-8080}` |
| nginx HTTPS | `storage-app` | 443 | `${APP_PORT:-8443}` |
| 后端 FastAPI | `storage-app` | `127.0.0.1:8000` | 不暴露 |
| Whisper (可选) | `storage-whisper` | 9000 | 仅 docker 内网 |

- **HTTP 8080** — 日常访问,无证书弹窗。浏览器麦克风要求 secure context,所以 HTTP 下
  用不了语音(localhost 除外);文字输入、3D、群机器人都不受影响
- **HTTPS 8443** — iPad / 手机用语音走这个。装一次本地根 CA 就彻底没弹窗。

  证书有两个入口,内容一样:**设置 → 证书 → 下载证书**(页面上有 iPad 的安装步骤),或直接访问
  `/ca.crt`。两个入口在 HTTP 和 HTTPS 上都能用,所以只开 HTTPS 一个端口也能装证书
  (发布页那份 `compose.nas.yml` 就是这么做的:先点过一次"不安全"警告,进「设置 → 证书」把证书
  装上,之后就不再弹)。

  装法:下载 → 设置 → 通用 → VPN与设备管理 → 安装 → 关于本机 → 证书信任设置 → 打开完全信任。

  CA 只生成一次,服务器证书每次启动按 `LAN_HOSTS` 重签(同一个 CA 签的,设备端不用重装,
  换地址也不用重装)

nginx 和 uvicorn 由 supervisord 一起带起(`deploy/supervisord.conf`),`./start.sh logs`
两个进程的日志都能看到;单独重启某一个:
`docker exec storage-app supervisorctl -c /etc/supervisor/conf.d/supervisord.conf restart backend`。
Whisper 的**服务名不能改** —— 后端按 docker DNS 名 `http://whisper:9000` 找它。

API 文档:`http://<host>:8080/docs`。

## 发版 (维护者)

```bash
# 写好根目录 CHANGELOG.md, 然后
git tag v0.8.0 && git push origin v0.8.0
```

`.github/workflows/release.yml` 会:跑 `ci.yml` 当闸门 → 构建 amd64+arm64 推 GHCR →
用 `.github/release-notes.md` 当 release 正文 → 附上版本钉死的 `compose.yml`。

**第一次发布后必须手动**把 GHCR 包设成 Public
([包设置](https://github.com/shimmerjordan/home_repo_git/pkgs/container/home_repo_git)
→ Change visibility),否则别人 pull 会 `unauthorized`。

发布页文案改 [`.github/release-notes.md`](../.github/release-notes.md)。

## 首次配置

打开 `http://<地址>:8080`,顶上有 5 个标签:语音 / 物品 / 空间 / 记录 / 设置。
设置改完点底部的"保存"才生效,没保存就切到别的小节也不会丢。

### 设置 → AI 模型
1. 选一个服务商(OpenAI / 硅基流动 / DeepSeek / 智谱 GLM / Claude 官方 / cc-trans / Ollama),地址和模型会填好;
   别家的选"其他,自己填地址"
2. 填密钥。存过的密钥不回显,留空就是不改
3. 点 **保存并测试** —— 模型回一句话就是通了;不通的话会写明原因,比如密钥不对、模型名不对、额度用完了
4. 其余很少动的在"高级"里:老 Ollama 不支持工具调用的,把「模型支持工具调用」关掉;想快一点,
   把「思考方式」关掉,Claude 类模型再把「投入程度」选 low,小模型勾「极速模式」;
   「回答长度上限」**别低于 2048**,太小会截断输出,多物品操作会丢条目

### 设置 → 语音
- **唤醒词**,默认 小库 / 小仓 / 管家
- **改库存前让我逐条确认**,默认开
- **听完先问我听得对不对**,默认关。识别常出错时再打开,30 秒没人理就自己发出去
- **把握低于 N% 时先问我**,默认 50%,关掉逐条确认时才起作用
- **把回答念出来**,默认开,对所有设备生效
- **把话变成文字**,默认"自动":能在本机认就在本机认,不行再换自己的 Whisper 或浏览器自带的。选"本机识别"就绝不换到
  要联网的那种
- 语音页「可以这样说」里的话可以改成自己常说的:点它旁边的"自定义"

### 把家搭起来
- 进**空间**页,点"加一个房间";想照着户型来就点"照户型画",拖一个长方形,或者沿着墙角一个个点
- 点"添加家具",从目录里把柜子、架子拖进画面,拖到哪儿就放哪儿;不想拖的点一下,自己找地方摆好。目录里没有的,用
  "自定义柜子",长宽高、几层几格随便填
- 点"调整布局"就能动已经摆好的:拖着走会贴墙、对齐、躲开别的家具,转向、升降、改大小在家具旁边的钮上,数字也能直接填。
  点"全屏"铺满屏幕慢慢摆,每一步都能撤销
- 调整布局时选中一个柜子,旁边就是它的尺寸和分层:离地多高、几层、每层多高、隔成几格、有没有门、是不是抽屉。往里加盒子
  的时候能选放在第几层第几格,3D 里也摆在那里
- 有好几个家的,在右上角的更多菜单里"新建一个家"
- 进**物品**页新增几件,或者"导入表格"批量导入(里面能下载模板)。分类、别名、用途不填也行,点"自动补全"帮你补上

## 数据持久化

```
./data/                # 整个目录挂到容器 /app/data, 是唯一的挂载点
├── storage.db       # SQLite 数据库
├── config.json      # LLM / 语音 / 机器人运行时配置 (含 API key,自行注意权限)
├── logs/            # 后端日志
└── certs/
    ├── ca.crt       # 本地根 CA (装到 iPad 上的就是它, 存在就绝不重新生成)
    ├── ca.key
    ├── server.crt   # 每次启动按当前 LAN_HOSTS 重签, CA 不变所以设备无需重装
    └── server.key
```

备份只需要 tar 这一个目录(属主是 root,要 `sudo`)。

### 数据兼容性

后端启动时执行 `backend/app/migrations.py` 里的 `run_all(engine)`(WebDAV 备份恢复后也会调
同一个函数,启动与恢复共用同一套逻辑),依次跑三道一次性迁移(均幂等):

1. **`ensure_columns()`** — SQLite ALTER 补齐后来才有的列(`geometry / uuid / pos_x / pos_z / enriched_for` 等),回填 UUID
2. **`ensure_indexes()`** — 给 `transactions` 表补 `item_id` / `location_id` 索引;老库(建表时
   还没有 `index=True`)靠这一步补齐,流水筛选和 pending-returns 接口不再全表扫
3. **`migrate_to_home()`** — 若无 `kind='home'` 行但存在 root 位置,自动建一个 `我家` 并把所有 root 改 parent。**ID、几何、items 全部不动**,只 UPDATE `parent_id`,外键完全保留。变更写入 AuditLog 可追溯。

CSV 导入同样向后兼容:老的 "客厅 / 沙发" 路径会被自动识别为遗留路径,前面补当前家的名字。新导出的 CSV 自带 "我家 / 客厅 / 沙发" 完整路径。

哪些旧版本的文件试过、新版导出的给旧版用会丢什么,见 [数据备份与导入导出](backup.md)。

## 开发模式(无 Docker)

```bash
# 后端
cd backend
pip install -r requirements.txt
DATABASE_URL=sqlite:///./data/storage.db CONFIG_PATH=./data/config.json \
  uvicorn app.main:app --reload --port 8000

# 前端
cd frontend
npm install
VITE_BACKEND=http://localhost:8000 npm run dev
# 浏览器打开 http://localhost:5173

npm test          # 摆放、分层这些纯计算的单测
npm run thumbs    # 改了家具模型或目录之后, 重拍目录里的小图 (要有能用显卡的 Chrome)
```

不在容器里跑就没有语音模型,识别会退回浏览器自带的。要本机识别,把 `Dockerfile` 里那两个文件下载到一个目录,
用环境变量 `STT_MODEL_DIR` 指过去。

`VITE_BACKEND` **必须显式传**:`frontend/vite.config.js` 里的默认代理目标是历史遗留的
`http://localhost:8765`,不设这个变量, 前端请求 `/api/*` 会打到一个没人监听的端口。

注意:开发模式没有 HTTPS,**麦克风只能在 `http://localhost`** 上工作(浏览器把 localhost 视为安全源)。要在局域网其他设备测语音,还是用 `./start.sh` 起完整 HTTPS 容器。

## 故障排查

| 现象 | 检查项 |
|---|---|
| 麦克风按钮无反应 | 「设置 → 诊断」看"安全连接"和"麦克风"两行,大概率是用了 HTTP |
| iPad RMS 波形为 0 | 「设置 → 诊断」点麦克风那行的"测试";若仍然没有,触屏点一下页面再试(iOS 要在手势里打开音频) |
| 唤醒词不触发 | 检查唤醒词配置非空;Safari 后台运行可能掉麦,前台保持页面打开 |
| LLM 报错 502 | 「设置 → AI 模型」点"测试连接";检查接口地址和密钥;Ollama 注意 `host.docker.internal:11434/v1` |
| AI 思考很慢 | 常说的话不经过模型,慢的是它听不懂、去问模型的那些。「设置 → AI 模型 → 高级」关掉思考、投入程度选 low,或勾极速模式;选轻量模型(glm-4-flash / qwen2.5-7b)。**别去调小回答长度上限**,那不会变快,只会截断 |
| 多物品操作漏条目 | `max_tokens` 别低于 2048,详见 [`docs/voice.md`](voice.md#max_tokens-别调小) |
| 存入新物品被并到别人头上 | 默认已开"改库存前让我逐条确认",在那一条里把"记到"改成新建 |
| 说处境推荐得不准 | 换大一点的模型最管用;其次把备注写清楚("防水创可贴""骑行用"),模型看得到备注的前 24 个字。想量一下,见 [`docs/voice.md`](voice.md#准确度评测台-backendeval) 的 `--live` |
| 飞书跑久了不响应 | `curl -s -b /tmp/c localhost:8080/api/diag \| jq .feishu`(先[登录](#登录));长连接会自愈,别反复重启容器 |
| 没有结果朗读 | 看「设置 → 语音」的"把回答念出来"和语音页的"念出回答"(只管这一台);iOS 偶尔需要触屏一次唤醒 speechSynthesis |
| 钉钉机器人没反应 | 看 [`docs/bots/dingtalk.md`](bots/dingtalk.md);最常见是公网不可达 |
| Telegram bot 不工作 | NAS 网络可能连不上 telegram.org,需要代理;看 [`docs/bots/telegram.md`](bots/telegram.md) |
| 飞书 bot 不工作 | 看后端日志 `feishu` 行;`lark-oapi` 是否安装;App ID/Secret/事件订阅 stream 模式是否开启 |
| 自签证书警告 | iPad Safari 一次性"高级 → 继续访问"即可,证书有效期 10 年 |
| 听错字 | 「设置 → 诊断」的"语音识别"一行看眼下是谁在认,能用"本机识别"就用它。东西的名字、别名登记过,听错的同音字会自己改回来;老是认错的叫法,加进那件东西的别名里 |
| 诊断里写着本机识别用不了 | 后面跟着原因:没有模型文件,或者没装上识别组件。用发布的镜像不会遇到,自己不用容器跑的见上面「开发模式」 |

更详细看「设置 → 诊断」的日志,网页和服务端的合在一起。
