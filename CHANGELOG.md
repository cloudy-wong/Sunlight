# Changelog

Sunlight 的版本变更记录。版本号与 `manifest.json` 的 `version` 及 Release tag 逐字一致（不带 `v`）。

## 0.12.0 · 2026-12-23 · 社区插件审核合规修复

- **社区插件审核合规（复检修复）**：设置页标题统一改用 `Setting.setHeading()`；移除全部直接内联样式写入（动态样式走 `--sl-*` 自定义属性），表格不再读写 `innerHTML`，剪贴板诊断改用 `Platform` API；`document.createElement` 全部改为 Obsidian `createEl/createDiv/createSpan` 辅助方法；移除 `styles.css`/`lilac.css` 中的 `!important` 与 `:has()`；清理 `globalThis`、裸定时器、`TFile` 强转、正则控制字符、硬编码 `.obsidian` 路径等告警；显式声明 `@codemirror/view` 并移除 `require()` 式导入。`eslint-plugin-obsidianmd` 推荐规则 0 error / 0 warning。
- **发布说明**：0.11.0 已发布过，本次以 0.12.0 发布以触发 Obsidian 社区插件更新检查。

## 0.11.0 · 2026-12-23 · Lilac UI Kit 视觉语言统一

- **完整采用 lilac-ui-kit 视觉语言**：新增 `src/ui/lilac/lilac.css`（构建时合并进 `styles.css`），统一颜色、字体、间距、圆角、阴影、层级、状态与组件风格；提供 Lavender / Playful / SaaS Blue 主题令牌与明暗解析，`--sl-*` 令牌桥接在暗色下不再被基线覆盖；保留既有功能与信息架构。
- **弹窗与控件**：全部 Sunlight `Modal` 统一标记 `.sl-lilac-modal`，样式仅作用于 Sunlight 弹窗，不影响 Obsidian 核心/第三方弹窗；补齐输入、按钮、焦点环、枚举胶囊（图标与卡片模式）。
- **可访问性与触控**：粗指针下分段控件、排序表头、筛选 chip、完成按钮等代表控件恢复 ≥44px 命中区；统一 `:focus-visible` 焦点环；主按钮改纯主色背景以保证白字对比度；`prefers-reduced-motion` 覆盖插件视图。
- **真实 Obsidian 1.15.1 核实后的布局修复**：看板卡片内边距裁切、Life OS 1024–1279 窄栏图表压扁、甘特头部控件溢出、任务表格列宽、PDF 批注卡裁切、幻灯片导航宽度、文档大纲命令打开空白。
- **合规**：新增 `THIRD_PARTY_NOTICES.md`，记录 lilac-ui-kit 的 MIT 许可、版权与来源；未修改 lilac-ui-kit 源目录，未引入新依赖、字体或图标。
- **验证**：`npm run build` / `typecheck` / `lint` 通过；`npm test` 128/128 通过；改造前后截图对比、真实客户端截图与外部独立评审记录归档在工作区 `evidence/execution/`；未执行项（POSIX 核心测试、人类外部签名用量导入等）如实记录。
- **不变**：仍为离线优先、默认不联网、零遥测；最低 Obsidian 1.10.2；数据模型与持久化格式未改动。

## 0.10.0 · 2026-12-10 · 视觉层 v3：设计系统收口、13 视图页面标题、窄屏可用性

- **视觉层（配色 / 间距 / 字号 / 密度 / 明暗 / 动效）统一**：新增动效缓动、交互面过渡与焦点环 token；卡片 / 行 / 控件共用两档过渡，`prefers-reduced-motion` 覆盖全部插件视图；面 / 线 / 阴影按主题发值；表格与计数一律等宽数字；插件内滚动条统一。
- **页面标题层 13/13**：任务表格、甘特、来源面板、剪藏、文档大纲、项目面板补页头；收藏库、CRM、幻灯片、PDF 页边注随后补齐。收藏库与 CRM 的汇总行改为纯数据（`共 N 篇 · 当前 M 篇`、`超期 N 位 · 从未联系 M 位 · 今天 …`），不再重复视图名。
- **窄屏（375）可用性**：任务表格按「标题 > 状态 > 优先级 > 操作 > 日期」让位，不再把标题压成省略号；Life OS ≥1024 两栏、≤480 表格收敛为四列；剪藏工具条控件与桌面同高；来源 / 剪藏 / CRM 卡片在 375 不再溢出或相贴；甘特页头换行、标签列收窄、横幅不被压扁。
- **CRM**：悬空 / 失效引用不再出现在列表（判定仍保留在 `data-dangling*` 供审计）；操作按钮 72×26 并与正文留 16 间距；卡片内边距回到卡片层。
- **修复**：看板滚动错位、CRM「从未联系」不渲染、PDF 中间预览与页内跳转、Bases 查询块缺表格骨架、幻灯片空态文案落在视口外。
- **测试**：`pnpm verify` 0；契约 122/109/13；a11y 8/8（最低 5.87:1）；视觉基线 52/52；全量 1280 过 / 5 条性能负载红（单跑均 PASS）。
- **不变**：仍为离线优先、默认不联网；最低 Obsidian 1.10.2；写 PDF 本体与 Oura 直连仍 deferred。

## 0.9.9 · 2026-12-08 · 工作台 Bases 查询反馈与自动化文件夹模板编辑器

- **Bases 查询反馈闭环（ui-domains/F）**：`运行查询` 在无活动笔记 / 无查询块 / 语法错误时给出明确提示（此前静默失败）；编译成功后自动打开生成的 Bases 结果视图（`Bases/Tasks-done.base`）。
- **自动化文件夹模板编辑器（ui-domains/E）**：工作台「自动化」面板与设置页都能直接添加 / 删除文件夹模板（AU01 校验、Windows 反斜杠归一、44px 触控、保存落盘 `data.json`）——此前模板只能手改 `data.json`。
- **修复**：工作台重渲染不再叠加重复面板（`renderBody` 幂等）；编辑器经 getter 读最新 settings（`saveSettings` 深拷贝替换后，增删不再写丢）。
- **测试**：单测全绿（相关 39/39；0.9.8 全量 1220 基线）；`pnpm verify` / `pnpm build` / `git diff --check` / i18n-guard 通过；两批各经独立审计 pass（E 批两轮）。
- **不变**：仍为离线优先、默认不联网；最低 Obsidian 1.10.2；写 PDF 本体与 Oura 直连仍 deferred。

## 0.9.8 · 2026-12-08 · 移动端布局收口、采集层级、工作台文案与英文包

- **查询块 / Bases 移动端布局（ui-gap/A）**：补齐 `.sl-query-*` / `.sl-bases-*` 样式——375/390px 无横向溢出；「改 status」按钮小屏整行、命中区 ≥44px、与状态文本不重叠；Bases 表列宽不互相挤压、溢出在容器内横向滚动；1440px 桌面布局不变。
- **采集 FAB 层级（ui-gap/B）**：移动端采集入口与面板不再浮在 Obsidian 模态层之上（改用 `--layer-modal` 相对层级，修复 P-71 登记的真机缺陷）；FAB 与面板相对层级语义不变。
- **工作台文案（ui-gap/D）**：14 张域卡显示本地化标题与真实一句描述（此前是英文 flag + 骨架占位）；头部「总览/域：X」走 i18n。
- **英文语言包与无障碍（ui-gap/C）**：新增 `en.json`（与 zh-CN 421 键逐键一致），按平台语言自动切换；9 处硬编码 aria-label 收进语言包。
- **CI**：dev 仓 Release 工作流跳过 `dev-*` 预发布 tag（不再红）。
- **测试**：单测 1220 全绿；`pnpm verify` / `pnpm build` / `git diff --check` / i18n-guard 通过；四批各经独立审计 pass。
- **不变**：仍为离线优先、默认不联网；最低 Obsidian 1.10.2；写 PDF 本体与 Oura 直连仍 deferred。

## 0.9.7 · 2026-12-07 · Canvas 触控收口与 PDF 批注副本

- **Canvas 触控**：375px 窄屏画布节点命中区 ≥44px，整图 fit 后 20 个节点均在屏内可点（P-74）；指针接管跟手误差 ≤0.15px（3 轮 ×5 次 60px 拖动），拖动节点不再带动画布平移，每次拖动只写 1 次盘；`pointercancel` 回退模型且 0 写；节点起手双指捏合不移动节点；双击只打开 1 个标签（P-75）。
- **PDF 批注副本**：新增命令「导出 PDF 批注副本」（`export-pdf-annotated-copy`）：把当前 PDF 的库内批注渲染为高亮副本 `*.annotated.pdf`，并保留 `*.pdf.bak`；原 PDF 永不改写。真机（Samsung SM-N975U / Android 12）实测原 PDF sha256 不变（该真机证据已被 2026-12-07 复审判 fail，见本节末更正）。
- **维护卡**：P-74/P-75 收入 76 卡包并完成，`DEV_STATE` 76/76。
- **测试**：单测 1095 全绿；`regress --full` 14/14；`pnpm verify`、`pnpm build` 通过。
- **不变**：仍为离线优先、默认不联网；最低 Obsidian 1.10.2；写 PDF 本体与 Oura 直连仍 deferred。

> **2026-12-07 更正（PDF 批注副本 A5）**：独立复审 `QA/pdf-writeback-20261206/audit-round2.json` verdict=fail。真机证据在审计后追加且未复审，`*.annotated.pdf` / `*.pdf.bak` 产物缺失，`realdevice.json` 无设备/时间戳/输出哈希；按协议该证据为 `EVIDENCE_STALE`。在补足可复算产物与设备回执并复审前，不宣称「真机实测通过」。桌面当前构建复现已记录在 `QA/pdf-writeback-20261206/desktop-runtime.json`（原 PDF sha256 不变、`.bak` 等同原文、`.annotated.pdf` 849748 B）。

## 0.9.6 · 2026-12-06 · PDF 页边注跳页修复与契约补充

- **PDF**：点页边注后跳转到对应 PDF 页（桌面/手机）；手机端会切到 PDF 标签。真实 PDF（`Papers/Meta_Prompting.pdf`）A8 真机三步通过：选区弹窗、保存批注、点第 10 页跳转；原 PDF 不被改写。
- **契约**：C-01 新增 `journal-period` 类型与 `period`/`year`/`month` 字段；P-23/P-24 明确「自动顺延只渲染、显式应用确认后仅写 `start`」；P-61 边界表补「仅 URL 联网抓页 / 断网降级」；ADR-08 记录。
- **测试**：`count-todos` 临时项目补齐 `zh-CN.json` 资产；最终 `regress --full` **14/14**、单测 PASS、`pnpm verify` 0。
- **不变**：仍为离线优先、默认不联网；最低 Obsidian 1.10.2；写 PDF 本体与 Oura 直连仍 deferred。

## 0.9.5 · 2026-12-06 · 研究/日记/导出/甘特接线与 D2 收口

- **研究**：新增来源面板（`Sunlight: 打开来源面板`），可把 `@citekey` 拖入正文并自动重建 `## 参考文献`；新增 `Sunlight: 更新参考文献` 命令。
- **PDF**：新增 `Sunlight: 批量生成文献笔记`（当前文件夹 PDF → dry-run 预览 → 确认后 20 篇/批；幂等、不覆盖、悬空不建空笔记）。
- **日记**：新增 `Sunlight: 打开年日记` / `打开月日记`（`Journal/2026.md`、`Journal/2026-12.md`；日日记不变）。
- **文档**：新增 `Sunlight: 导出静态文档`，导出到 vault 内 `Exports/<文档>/`（`index.html` + `assets/` + `manifest.json`，桌面/移动可用，不联网）。
- **甘特**：新增「应用顺延」按钮与 `Sunlight: 应用甘特顺延` 命令；二次确认后只写回任务 `start`，逐条 mutationId，失败可见可重试。
- **测试**：D2 收口；最终 `regress --full` **14/14**、单测 PASS（ACL 无效环境按探针跳过真实 ACL 半段，mock 半段仍强断言）。
- **不变**：仍为离线优先、默认不联网；最低 Obsidian 1.10.2；PDF 写本体与 Oura 直连仍 deferred。

## 0.9.4 · 2026-12-05 · v1.1 完整性修复（非 PDF）

- **采集**：`capture-uri` / 批量导入不再只写 URL，接入真实抓页（仍受 `privacy.networkEnabled` 门控，关闭时照旧只写链接）；`capture.defaultFolder` 与 `capture.dedupeWindowDays` 生效（非法目录回退 `inbox`）。
- **剪藏**：剪贴板只有 URL 时也会抓页；通用模板正文不再为空（article/main 语义回退）；站点模板 2→5（新增知乎、掘金、GitHub）。
- **查询**：`file.*` 谓词（folder/name/path）与 `file.mtime` 谓词/排序在本地求值生效；`sum` 合计渲染为合计行；`run-query` 成功后有路径提示。
- **收藏库**：移动端 10k 不再全量 DOM（>120 行窗口化 + 滚动换窗）；桌面行可点击打开笔记、可直接改评分；评分支持 +2/−2（0…10）。
- **工作台**：域卡片可点击（键盘 Enter/Space 同触发），无专用命令的域回退到该域作用域工作台。
- **项目**：新增「新建项目」命令（模板创建；同名 task 笔记拒写）；项目面板显示进度、逾期与健康度。
- **研究**：新增「打开文档大纲」命令（读 metadataCache 标题）。
- **自动化**：文件夹模板在 rename 进规则文件夹时也保护已有正文，不再被模板覆盖。
- **门控**：tasks/basesQuery/journal/projects/automation/library/crm/canvasRoom 按 flag 注册；CRM 与 Canvas 默认关时不再注册命令/视图；flag 变更提示重载。
- **测试**：单测 1041/1042（唯一红为沙箱 ACL 环境项，与本版无关）；`pnpm verify`、`pnpm build`、i18n guard 全绿。
- **不变**：仍为离线优先、默认不联网；最低 Obsidian 1.10.2；PDF 页边注的 v1.1 真机验收（A8）仍在进行，不影响本版既有 PDF 批注功能。

## 0.9.3 · 2026-12-04 · i18n 运行时与移动端页边注修复

- **运行时 i18n**：新增 `t()` 与 `zh-CN` 语言包（146 键），迁移 154 处用户可见文案；更多语言包计划在 v1.1。
- **移动端页边注**：修复冷启动首屏空白——首屏直接看到第一条批注（真机确认 Samsung SM-N975U / Android 12 / Obsidian 1.15.1）。
- **工程/测试**：开发仓 CI 三个 job（build / test / verify）全绿；修掉 Windows runner 上「fixture 被检出成 CRLF」与「本机 5 万篇 dev-vault 语料缺失」造成的假红；性能套件的锚点 id 采样预热 1→2 轮（阈值 50ms 与样本数不变）。
- **不变**：仍为离线优先、默认不联网；最低 Obsidian 1.10.2；库文件与 PDF 本体的处理口径与 0.9.2 一致。

## 0.9.2 · 2026-12-04 · 移除直接文件系统访问

- 插件运行包不再包含 Node `fs`：社区扫描的 “Direct Filesystem Access” 警告应消失。
- QA 日志（事件/错误码/dry-run）改为由 QA harness 通过 `installQaWriter` 注入写盘函数；生产环境只保留内存缓冲。
- `.base` 的读取、mtime 与写回改走 `app.vault.adapter`（异步）；`.base` 并发合并逻辑不变。
- `readTask` 改为强制注入 `TaskReadIo`，不再在插件里懒加载 `node:fs`。
- 只读库不再在渲染前用 `fs.access` 预探测；点击“改 status”时由 mutation 层捕获 EACCES 并返回 `QUERY-READONLY`，文件与 mtime 不变。
- 验证：`tsc --noEmit`、`eslint .`、`esbuild production` 通过；`main.js` 中 `require("fs")` / `node:fs` 命中数为 0。

## 0.9.1 · 2026-12-04 · 社区审核修复

- `manifest.json` / `package.json` 的 description 改为英文、不含 “Obsidian”、不以插件名开头、以句号结尾，修复社区扫描的 1 条 Error 与 2 条 Warning。
- 根 `README.md` 改为纯英文（中文说明在 `README.zh-CN.md`），修复 “README does not appear to contain English text” Warning。
- `styles.css` 清理 CSS lint：去掉 `text-decoration`/`multicolumn` 的告警写法，移除 `!important` 焦点描边，改用 `box-shadow` 焦点环。
- Release workflow 增加 `actions/attest-build-provenance@v2`，为 `main.js`、`manifest.json`、`styles.css` 生成 GitHub artifact attestations，消除 “Missing GitHub artifact attestations”。
- 新增 `docs/listing.md`：社区上架文案（短/长描述、分类、截图表、审核备注、提交清单）。
- 行为说明：Vault Enumeration 与 Clipboard 是工作台索引和用户主动采集的设计行为；Node `fs` 仅用于 QA 日志与库内 `.base` 的原子读写，正常运行不访问库外路径。

## 0.9.0 · 2026-12-04 · 首个公开 alpha

首个可试用的 alpha。覆盖任务、查询、采集、日记、项目、研究、文档、Life OS、CRM、网页捕捉、PDF 批注、Canvas、媒体库与自动化共 14 个域；桌面端与移动端可用，最低 Obsidian 1.10.2。

### S14 · Life OS 与 CRM

- Life OS：睡眠/运动/财务记录 schema，30/60/90 天趋势；健康与财务看板在 360 天数据量内保持渲染预算。
- 第三方数据：Oura 导出文件（JSON/CSV）导入、判重与来源标记；直连为实验能力，默认关闭。
- 个人 CRM：上次联系与联系频率推断、联系卡片与「该联系谁」视图、误报可手工纠正、10k 链接推断。
- 多设备与规则迁移：同名联系人、缺失链接、多设备并发写入均有降级路径。

### S15 · 收口

- 真机矩阵：14 个域在 Samsung Galaxy Note10+ / Android 12 / Obsidian 1.15.1 上逐域取证。
- 性能预算：6 项全部达标（最紧一项 79.56ms / 300ms）。
- 无障碍：明暗两套主题 8/8 场景达标（最低对比度 4.51:1，焦点可见）。
- 设置迁移：无 `schemaVersion` 的旧设置幂等迁移，自定义项保留；二次启动零写入。
- i18n 清点：用户可见文案清单收口（779 键）；运行时 `t()` 迁移留待 v1.1。

### 发布物

- `main.js`（esbuild production 构建）、`manifest.json`、`styles.css`。
- 版本 `0.9.0` · `minAppVersion` `1.10.2` · tag `0.9.0`。
- `manifest.json` 的 `description` 已按社区面板扫描规则改写（不含 "Obsidian"、不以插件名开头、以句号结尾）；README 增补英文简介。同版本替换发布，未升版。

### 已知限制

- 首个 alpha：设置键、命令与视图可能在小版本内调整；升级前请备份库。
- Oura 直连默认关闭，推荐使用导出文件导入。
- Obsidian Publish 无公开部署 API：只提供发布清单与本地静态导出，不自动部署。
- 文案暂为中文；i18n 运行时迁移、PDF 页边注移动端首屏布局问题留待 v1.1。
- 天气能力在 0.9.0 中尚未接线（不会发出请求）。
- 社区插件市场尚未收录。

[隐私口径](docs/privacy.md) · [MIT License](LICENSE)
