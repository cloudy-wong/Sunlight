<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md"><b>简体中文</b></a>
</p>

<h1 align="center">Sunlight</h1>

<p align="center">
  <em>把任务、查询、日记、项目与知识采集收进同一个 Obsidian 工作台。</em>
</p>

<p align="center">
  <code>Obsidian 1.10.2+</code> ·
  <code>MIT</code> ·
  <code>v0.10.0 alpha</code> ·
  <code>桌面端 + 移动端</code>
</p>

---

> **Alpha · 0.10.0** —— 核心流程可用，但设置键、命令与视图名仍可能在小版本内调整。升级前请先备份库。

## 界面

<p align="center">
  <img src="docs/assets/workbench.png" width="860" alt="Sunlight 工作台：14 个功能域">
</p>

| 任务仍是普通笔记 | 客户按逾期天数排序 |
|---|---|
| <img src="docs/assets/tasks-table.png" width="420" alt="任务表格读取笔记与属性"> | <img src="docs/assets/crm.png" width="420" alt="客户跟进列表按逾期天数排序"> |

*0.10 界面：工作台把 14 个功能域收在一处；任务表格直接读普通笔记与属性、可在表格里就地筛选；CRM 按「多久没联系」排序。*

Sunlight 把 **14 个功能域**收进同一个 Obsidian 工作台：任务、数据库式查询、日记、项目、研究、PDF 批注、Canvas 与知识采集。它坚持**离线优先**：默认不联网、零遥测；除非你主动开启某个联网功能，否则库内容不会离开你的设备。

## 为什么是 Sunlight

很多 Obsidian 工作流最后会变成一堆插件：每个插件一套视图、一套数据模型。Sunlight 的做法是把数据继续留在普通笔记与属性里，只在上面加视图和自动化：

- **笔记仍然是笔记。** 任务、来源、客户、媒体都是普通 Markdown 笔记，保留 frontmatter、反链与图谱可见性。
- **一个工作台，多个域。** 任务表格、项目看板、甘特时间线、查询视图与各域面板共享同一份索引。
- **默认安静。** 不需要账号、不上云、不做分析；联网是显式开关，且只允许文档中列出的白名单地址。
- **桌面端与移动端同一套。** 主视图提供窄屏布局，手机上也能完成核心操作。

## 功能

Sunlight 按 14 个域组织。其中 7 个默认开启，其余在稳定前需要手动打开。

| 默认开启 | 可选 / 实验 |
|---|---|
| **任务** —— 表格、看板、甘特、依赖、重复规则 | **学术写作** —— 引用解析、大纲、幻灯片、静态导出 |
| **查询** —— `.base` 之上的查询块与查询视图 | **文档与发布** —— 发布清单、静态导出 |
| **采集** —— URI、剪贴板、网页剪藏 | **Life OS** —— 睡眠、运动、财务、趋势看板 |
| **日记** —— 日记模板、天气字段、周期笔记 | **个人 CRM** —— 上次联系、「该联系谁」 |
| **项目** —— 项目面板、模板、汇总视图 | **PDF 页边注** —— 只读 PDF、页锚点批注 |
| **媒体与收藏库** —— 字段 schema、排序筛选 | **Canvas** —— 文章控制室、创意碰撞板 |
| **自动化** —— 保存钩子、格式化规则、last-updated | — |

主要入口是命令面板里的 **Sunlight** 命令组（`Sunlight: 打开工作台`）；工作台里的域卡片会打开对应命令，没有专用命令的域会打开该域作用域的工作台。

## 安装

要求 Obsidian **1.10.2 或更高**。桌面端与移动端均支持（`isDesktopOnly: false`）。

### 社区插件市场

Sunlight 已发布到 Obsidian 社区插件市场。在 **设置 → 第三方插件 → 浏览** 里搜索 **Sunlight** 即可；市场可能滞后于最新版本（当前 **0.10.0**），若显示旧版本，请用 BRAT 或手动安装。

### BRAT（alpha 阶段推荐）

1. 安装并启用 [BRAT](https://github.com/TfTHacker/obsidian42-brat)；
2. 在 BRAT 里添加 `cloudy-wong/Sunlight`；
3. 选择 `0.10.0` 版本，安装并启用。

### 手动安装

1. 从 [0.10.0 Release](https://github.com/cloudy-wong/Sunlight/releases/tag/0.10.0) 下载 `main.js`、`manifest.json`、`styles.css`；
2. 放进 `<你的库>/.obsidian/plugins/sunlight/`；
3. 重启 Obsidian，在 **设置 → 第三方插件** 里启用 **Sunlight**。

升级前建议备份库。插件只写库内文件与自己的 `data.json`。

### 开发构建

当前开发构建（0.10.0 之后）跟踪最新提交。它以私有 prerelease 交付：

- `https://github.com/cloudy-wong/Sunlight-dev/releases/tag/dev-0.10.0-20261208`

需要私有 `cloudy-wong/Sunlight-dev` 仓库权限。不要把它当作公开市场安装包。

## 隐私与联网

- **默认零出网。** `privacy.networkEnabled` 默认为 `false`；首次安装不会发出任何网络请求。
- **零遥测。** 不收集分析、崩溃或使用数据，没有 Sentry、GA 之类的上报，不把库内容发往任何服务器。
- **联网是白名单制。** 打开总开关后，只有以下路径：
  - `api.ouraring.com`（HTTPS）：Oura 直连，还需打开 `privacy.ouraEnabled`；本版本默认只支持文件导入；
  - 用户主动发起的网页剪藏：只抓取你确认过的 `http`/`https` URL；
  - 预留的自定义 HTTPS 主机白名单（默认空；0.10.0 暂无设置项）：用于未来的自建 Life OS 代理/中转；
  - `api.open-meteo.com`（HTTPS）：日记天气与 `{{weather}}`，仅在 `privacy.weatherCity` 设置后（0.10.0 起）；城市在本地解析（内置表或 `lat,lon`），只发送经纬度与日期。
- **关闭方法。** **设置 → Sunlight → 隐私 → 允许联网**；清空天气城市可停止天气请求；关闭后所有出网路径立即归零，无需重启。

完整口径见 [`docs/privacy.md`](docs/privacy.md)。

## 已知限制（0.10.0 alpha）

- 首个 alpha：API、设置键与视图名可能在小版本内调整；建议先备份库再升级。
- 运行时 i18n（`t()` + `zh-CN` 语言包）已在 0.9.3 落地；更多语言包计划在 v1.1 提供。
- Oura 直连为实验能力且默认关闭；推荐用导出文件（JSON/CSV）导入。
- Obsidian Publish 没有公开部署 API；插件只提供发布清单与本地静态导出，不自动部署。
- PDF 页边注不改写 PDF 本体；移动端页边注视图的首屏空白问题已在 0.9.3 修复（首屏直接看到第一条批注）。批注副本命令由桌面单测覆盖；真机验证（A5）仍待补。
- 天气默认关闭。0.9.8 起公开构建包含天气城市设置；打开联网并设置城市后，新建日记与文件夹模板会抓取 open-meteo 天气；城市留空则不发请求。
- 社区市场可能滞后于最新版本（0.10.0）；BRAT 与手动安装跟随当前版本。

## 开发

```bash
git clone https://github.com/cloudy-wong/Sunlight.git
cd Sunlight
pnpm install
pnpm build        # 产出 main.js 与 styles.css
pnpm test
pnpm lint
```

本机验证环境为 Node.js 24 与 pnpm 12。插件目标版本为 Obsidian `1.10.2+`，使用 esbuild 构建。

## 许可

MIT，见 [`LICENSE`](LICENSE)。作者：Cloudy Wong。

[隐私政策](docs/privacy.md) · [English README](README.md)
