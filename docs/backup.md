# 数据备份与导入导出

把全部数据异地备份到任意 WebDAV 网盘 (坚果云 / Nextcloud / 群晖 Drive / InfiniCLOUD 等),
支持**选择性备份**、**GFS 分层保留**、**定时自动备份**、**AES-256 加密**与**恢复**。
入口: 设置 → 备份。

## 备份了什么

| 组件 | 内容 | 说明 |
|---|---|---|
| `settings` | `config.json` | app 设置 (含 LLM key / 机器人 token —— 建议开加密) |
| `inventory` | `db/storage.db` + `items.json` + `locations.json` | 物品 + 位置/房间。**裸 SQLite 快照是恢复主道** |
| `transactions` | `transactions.json` | 操作流水 (可读导出;数据本就在裸 DB 内) |
| `audit` | `audit.json` | 审计日志 (同上) |
| `logs` | `logs/app.log*` | 系统日志 |

> 设计取舍: 以**整库 SQLite 快照**为恢复主道 —— 以后加表/加字段自动覆盖、零维护;
> JSON 是可读导出, 便于人工查看备份内容。详见 [`backend/app/services/backup.py`](../backend/app/services/backup.py)。
>
> 登录口令 (`data/auth.json`) 和本地根证书不进网盘备份: 恢复到另一台机器上, 用那台机器自己的口令。
> 换服务器要连这些一起带走, 用下面的「换服务器」。
>
> 注意: 恢复 `database` 必须有裸库 `db/storage.db`, 它只在勾选 `inventory` 组件时入包。
> 只勾了流水或审计的备份包无法恢复数据库, 会明确报错。

## 换服务器:整机导出与导入

设置 → 备份 → 「换服务器」:

1. 旧服务器上点**导出全部数据**,得到 `storage-all-YYYYMMDD-HHMMSS.zip`
2. 新服务器装好后打开,按提示先随便设一个口令(导入后会换成旧服务器的)
3. 设置 → 备份 → **导入全部数据**,选那个文件;先列出里面有什么,默认全部恢复,点「恢复」
4. 用**旧服务器的口令**重新登录;重启一次容器,让根证书生效
5. 停掉旧服务器,否则两边的机器人和定时备份会一起跑

整机导出比网盘备份多这几样(放在包里的 `access/`),恢复时是单独一项「登录口令和本地根证书」:

| 文件 | 作用 |
|---|---|
| `auth.json` | 改过的登录口令(摘要) |
| `session.key` | 会话签名密钥:域名不变时,原来登录着的设备不用重登 |
| `certs/ca.crt` `ca.key` `ca.srl` | 本地根 CA:手机、平板装过的证书继续有效;服务器证书启动时按新地址重签 |

没开登录(`AUTH_DISABLED=1`)时导出里不带这几样。文件没有加密,里面有各种密钥,搬完记得删掉。

## 备份包格式

`backup-YYYYMMDD-HHMMSS.zip` (加密时为 `...enc.zip`),内部:

```
manifest.json   # 版本 / 时间 / 组件 / 各文件 sha256
config.json     # settings
db/storage.db   # SQLite 一致性快照 (sqlite3 .backup())
data/*.json     # 逻辑导出
logs/app.log*   # 日志
```

加密: PBKDF2(SHA256, 20万次) 派生密钥 + AES-256-GCM,文件头 `VSBK1 | salt(16) | nonce(12) | 密文`。
**口令丢失 = 无法恢复加密备份**,请妥善保管。

勾了加密却没设口令时,备份照常做,但**不会加密**(页面上会写明,后端日志里也有一条警告)。

## GFS 分层保留

每个**日 / 周 / 月**桶各保留最近一个,日/周/月分别保留最近 `keep_daily` / `keep_weekly` / `keep_monthly` 个,
其余在每次备份后自动删除。同一天备份多次的,只留最新那份 —— 选"每小时"也是这样。
无法解析时间戳的文件名一律保留 (不误删)。纯函数 `apply_gfs`,可单测。

## 调度

界面上是「自动备份」里的「多久一次」:不自动备份 / 每小时 / 每天 / 每周一,后两种再选几点。

对应配置里的两个字段:`enabled` 为真、并且 `schedule` 不是 `manual`(可选 `hourly` / `daily` / `weekly`)才会自动跑,
`daily`/`weekly` 在 `hour` 点触发。调度器与 Telegram/Feishu 同样是 asyncio 任务,改配置即时生效 (无需重启)。

## 恢复

从备份历史点「恢复」,或「从文件恢复」上传备份包(整机导出的文件也认)。先列出里面有什么(什么时候备份的、多少件物品、多少个位置),
挑好恢复哪些,点了「恢复」才换:
- `settings` → 写回 `config.json` 并热重载
- `database` → `engine.dispose()` 后用快照覆盖库文件,再跑迁移 (与启动共用 `migrations.run_all`,旧库自动升级)
- `logs` → 写回日志目录
- `access`(只有整机导出有) → 换掉登录口令、会话密钥和根证书,放在最后做

**恢复前会自动把当前 DB + config 本地快照到 `data/_pre_restore_<时间戳>/`**(换登录和证书时连它们一起)以便回滚。口令不对、文件没下全、
里面的库打不开时,直接说明原因,现有的数据一点不动。

旧版本的备份可以直接用:v0.7 起到 v0.10.1 各取一份实测过,加密和不加密的都恢复得回来,物品、位置、流水、
审计逐字段对得上。小程序版导出的备份也认。

## 用 CSV 导入导出

物品页的「导入表格」「导出表格」。备份是整库照搬,CSV 适合在 Excel 里批量改、或者只搬物品。

**导出**的表格前面是物品,位置写全路径;末尾以 `#` 开头的行是全部位置,连尺寸、分层、朝向一起带着。留着这些行,导进一台
空的机器,3D 里还是原来的样子。

**导入**先看后导:选好文件,列出会新增哪些、改哪些(每一栏从什么改成什么)、哪几行没用上和原因,点了「导入」才写。

- 三种并法:合并(同名的照表格改,没有的新增)、全部追加、清空后导入
- 空格子默认不动原来的内容;表格里没有的列永远不动
- 同一份表格再导一次,不会多出东西
- 编码、分隔符、中英文表头都自动认,用 Excel 另存过的(GBK、制表符)也行
- 真要写的时候先把现有数据存一份到 `data/_pre_import_<时间戳>/`

旧版本导出的表格可以直接用(v0.5 到 v0.10.1 取了 7 个版本实测,物品一件不差)。那时候的表格里没有位置的尺寸,
导进空机器后家具按默认大小自动摆开。反过来,新版导出的表格旧版也读得了,只有备注里以 `#` 开头的那几行会丢。

## REST API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/backup/settings` | 配置 (密钥脱敏) + 组件目录 + 能力 |
| PATCH | `/api/backup/settings` | 改配置 (空密码/口令 = 保持不变) |
| POST | `/api/backup/test` | 测试 WebDAV 连接 |
| POST | `/api/backup/run` | 立即备份 (可传 `components` 覆盖) |
| GET | `/api/backup/list` | 远程备份列表 |
| GET | `/api/backup/download/{name}` | 下载备份包 |
| DELETE | `/api/backup/{name}` | 删除备份 |
| POST | `/api/backup/restore` | 从远程备份点恢复 (`dry_run` 只看里面有什么,`targets` 挑着恢复) |
| POST | `/api/backup/restore-upload` | 上传备份包恢复 (同上)。整机导出也从这里导入 |
| GET | `/api/backup/export-all` | 整机导出 (换服务器用) |

## 依赖与降级

新增依赖 `webdav4` (WebDAV 客户端) 与 `cryptography` (加密),均**可选降级**:缺库时后端照常启动,
仅对应能力不可用 (备份页会提示)。旧 Docker 镜像不重建也能跑。

## 各网盘填法速查

| 网盘 | 服务器地址 | 账号 / 密码 |
|---|---|---|
| 坚果云 | `https://dav.jianguoyun.com/dav/` | 邮箱 / **应用密码**(账户安全里生成) |
| Nextcloud | `https://你的域名/remote.php/dav/files/用户名/` | 用户名 / 密码(建议应用专用密码) |
| 群晖 | `https://NAS:5006/` (开启 WebDAV Server 套件) | DSM 账号 / 密码 |
| InfiniCLOUD | `https://你的子域.teracloud.jp/dav/` | 账号 / 应用密码 |
