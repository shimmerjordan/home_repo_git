> **License: GNU AGPL-3.0-or-later** —
> 任何人可以自由使用、修改、分发本仓库代码,**但只要分发或通过网络提供服务,
> 都必须将完整源码(含修改部分)以同样的 AGPL-3.0 协议公开**。
> 详见根目录 [`LICENSE`](LICENSE)。商业闭源使用请先联系作者获取例外授权。

# 语音仓储管家 (Voice Storage)

[![CI](https://github.com/shimmerjordan/home_repo_git/actions/workflows/ci.yml/badge.svg)](https://github.com/shimmerjordan/home_repo_git/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/shimmerjordan/home_repo_git?sort=semver)](https://github.com/shimmerjordan/home_repo_git/releases/latest)

[部分功能视频示例](https://www.bilibili.com/video/BV1vZ5a69EvH/?share_source=copy_web)

家庭杂物仓储管理系统,通过**语音 / 钉钉群 / Telegram / 飞书群**查找、存放、取出物品。
不用报名字也行:说"我摔倒了",它挑出碘伏、创可贴和放在哪;说"我要骑车了",它挑出头盔、手套和打气筒。

前端跑在 iPad 浏览器,服务端用 Docker Compose 部署在 N5105 这类工控 NAS 上 —— **前后端同一个容器** (`storage-app`: nginx + FastAPI, supervisord 带起)。
声音就在这个容器里认成字,常说的话也在本地听懂;本地听不懂的才把文字(物品名、位置、标签这些)发给你自己配的 LLM。

支持**多个"家"**(我家 / 老家 / 父母家)。3D 里是一间有光影、有木纹的屋子,东西按放的位置摆在柜子里;
语音找到东西时镜头飞过去,柜门自己打开,挡在前面的家具淡掉。家具从目录里挑,直接在 3D 里拖、转、调高低。

## 跑起来

```bash
mkdir -p voice-storage && cd voice-storage
curl -fLO https://github.com/shimmerjordan/home_repo_git/releases/latest/download/compose.yml
printf 'LAN_HOSTS=%s\n' "$(hostname).local" > .env   # iPad 走 HTTPS 用语音时要
docker compose up -d
```

打开 `http://<NAS-IP>:8080` → 设置 → AI 模型,填好密钥,点"保存并测试" → 开干。
iPad 用语音走 `https://<NAS-IP>:8443`,在 设置 → 证书 里下载并信任本地 CA 后零弹窗。

NAS 图形界面 (QNAP Container Station / 群晖 Container Manager) 用发布页上那份
**compose.nas.yml**: 不含变量、只开 HTTPS 一个口, 可以整段粘进去。

从源码编译、旧双容器版迁移、端口/环境变量、发版流程都在 [`docs/deployment.md`](docs/deployment.md)。

---

## 文档导航

| 模块 | 说明 |
|---|---|
| **[deployment](docs/deployment.md)** | 两种部署方式 / 端口约定 / 双容器迁移 / 首次配置 / 数据持久化 / 发版流程 / 故障排查 |
| **[architecture](docs/architecture.md)** | 运行时拓扑 / 一句话怎么变成操作 / 项目结构 / 3D 是怎么画出来的 / 数据模型 / 性能与功耗取舍 |
| **[voice](docs/voice.md)** | 一次对话怎么走 / 谁来把声音变成字 / LLM 配置 / 加速 tips / 准确度评测台 / iOS 注意事项 |
| **[api](docs/api.md)** | REST API 速查 + OpenAPI 文档入口 |
| **[backup](docs/backup.md)** | WebDAV 备份 / 选择性 + GFS 分层保留 / AES 加密 / 恢复 / CSV 导入导出 |
| **[bots/](docs/bots/README.md)** | 群机器人接入总览 + 对比表 |
| **[CHANGELOG](CHANGELOG.md)** | 版本演进 |

---

## 功能一览

- **仓储核心**:物品(名称/别名/分类/标签/数量/单价/位置)+ 无限层级位置 + 多个"家" + 流水与审计日志
- **导入导出**:CSV 先看会改什么再导入,老版本导出的都认;导出的表格连位置的尺寸和分层一起带着,换机器也能用
- **自动补全**:新登记的物品自动补上分类、别名和用途标签,先查内置词典,不认识的才问模型,拿不准就空着;补了什么能看、能撤销
- **说完就办**:本机识别,不用联网,边说边出字;常说的话不调模型,从说完到出结果不到 1 秒(开发机实测)
- **五个页面**:语音 / 物品 / 空间 / 记录 / 设置,iPad 横竖屏和手机都能用
- **说处境就行**:"我摔倒了""我要骑车了""有哪些工具",按用途分组推荐,家里没有的照实说没有
- **空间**:3D 和平面图看的是同一份数据。从目录里挑家具,拖、转、调高低和大小,自动贴墙、对齐、标距离;柜子有几层、每层隔几格、
  装门还是抽屉都自己定;能全屏。没摆过的家具自己靠墙;旧平板默认用省电画质,先给平面图
- **也能在群里说**:钉钉 / Telegram / 飞书群机器人,小改动直接做,有风险的先问
- **改库存前先确认**(默认开启):会改数据的话先出方案,不直接写库;名字相近默认建新物品,不悄悄合并;记录页可以撤销
- **WebDAV 备份**:选择性组件 + GFS 日/周/月分层保留 + AES-256 加密,坚果云/Nextcloud/群晖等均可([配置](docs/backup.md))
- **LLM 接入**(完全可配置):OpenAI 兼容 + Anthropic `/v1/messages`,预设 OpenAI/硅基流动/DeepSeek/智谱/Claude/cc-trans/Ollama。
  回答长度上限别调太小,详见 [`docs/voice.md`](docs/voice.md)
- **诊断**(在设置里):服务端、AI、麦克风、语音识别、飞书长连接逐项自检,前后端日志合在一起看

完整版本历史见 [`CHANGELOG.md`](CHANGELOG.md)。
