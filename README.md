# Sunlight

Sunlight 是一个 Obsidian 工作台插件：把任务、查询、日记、项目、研究与知识采集收进同一个工作台。

`0.9.0` 是首个公开 alpha：核心流程可用，但设置键、命令与视图仍可能在小版本内调整。

## English

Sunlight is an Obsidian workbench plugin that brings tasks, queries, journals, projects and knowledge capture into one workspace across 14 feature domains. It is offline-first: networking is disabled by default and the plugin collects no telemetry, so vault content never leaves your device unless you explicitly turn networking on. Network access is opt-in and restricted to a small, documented allowlist (see [`docs/privacy.md`](docs/privacy.md)). The plugin is MIT-licensed and runs on Obsidian 1.10.2 or later on desktop and mobile.

## 功能

插件按 14 个域组织，其中 7 个默认开启、7 个默认关闭（在设置里逐个打开）：

| 默认开启 | 默认关闭（实验/延后） |
|---|---|
| 任务（表格 / 看板 / 甘特 / 依赖 / 提醒） | 学术研究与写作（引用解析 / 大纲 / 幻灯片 / 静态导出） |
| 数据库式查询（`.base` 上的查询块与查询视图） | 文档撰写与发布（发布清单 / 静态导出） |
| 知识采集（URI / 剪贴板 / 网页捕捉） | Life OS（睡眠 / 运动 / 财务 / 趋势看板） |
| 日常记录（日记模板 / 天气 / 周期笔记） | 个人 CRM（上次联系 / 「该联系谁」） |
| 轻量项目管理（项目面板 / 模板套用） | PDF 页边注（只读 PDF / 页锚点批注） |
| 媒体与收藏库 | Canvas 创意空间 |
| 自动化（保存钩子 / 格式化 / 规则） | — |

主要入口：命令面板里的 `Sunlight: 打开工作台`，以及右侧/主区域的 Sunlight 视图；具体命令以命令面板中 `Sunlight` 分组为准。

## 安装

要求 Obsidian **1.10.2 或更高**（`minAppVersion`），桌面端与移动端均支持（`isDesktopOnly: false`）。

### 社区插件市场

`0.9.0` 尚未收录到 Obsidian 社区插件市场；审核通过后可直接在「设置 → 第三方插件 → 浏览」里搜索 `Sunlight`。

### BRAT（推荐用于 alpha）

1. 安装并启用 [BRAT](https://github.com/TfTHacker/obsidian42-brat)；
2. 在 BRAT 里添加 `cloudy-wong/Sunlight`；
3. 选择 `0.9.0` 版本安装并启用。

### 手动安装

1. 从 [Release 0.9.0](https://github.com/cloudy-wong/Sunlight/releases/tag/0.9.0) 下载 `main.js`、`manifest.json`、`styles.css`；
2. 放进 `<你的库>/.obsidian/plugins/sunlight/`；
3. 重启 Obsidian，在「设置 → 第三方插件」里启用 **Sunlight**。

升级前建议备份库；插件只写库内文件与插件自己的 `data.json`。

## 隐私与联网

- **默认零出网**：`privacy.networkEnabled` 默认为 `false`，首次安装不会发出任何网络请求。
- 打开总开关后，插件只有以下联网路径（详见 [`docs/privacy.md`](docs/privacy.md)）：
  - `api.ouraring.com`（HTTPS）：Oura 直连，需再打开 `privacy.ouraEnabled`；本版本默认只支持导出文件导入；
  - 用户主动发起的网页剪藏：按你提供的 `http`/`https` URL 抓取该页（仅在你确认剪藏时发生）；
  - 用户自定义主机（仅 HTTPS，默认空列表）：为 Life OS 配置的自建代理/中转。
- **零遥测**：不收集分析、崩溃或使用数据，没有 Sentry/GA 之类的上报，不把库内容发往任何服务器。
- **关闭方法**：设置 → Sunlight → 隐私，关闭「允许联网」；关闭后所有出网路径立即归零，无需重启。

## 已知限制（0.9.0 alpha）

- 首个 alpha：API、设置键与视图名可能在小版本内调整；建议先备份库再升级。
- 文案目前为中文，i18n 运行时（`t()` + 语言包）留待 v1.1。
- Oura 直连为实验能力且默认关闭；推荐用导出文件（JSON/CSV）导入。
- Obsidian Publish 没有公开部署 API：插件只提供发布清单与本地静态导出，不自动部署。
- PDF 页边注不改写 PDF 本体；移动端页边注视图存在已知的首屏空白问题（v1.1 修复）。
- 天气能力在 0.9.0 中尚未接线（不会发出请求），接入后会同步更新隐私口径。
- 社区插件市场尚未收录。

## 许可

MIT，见 [`LICENSE`](LICENSE)。作者：Sunlight Contributors。

隐私口径：[`docs/privacy.md`](docs/privacy.md)
