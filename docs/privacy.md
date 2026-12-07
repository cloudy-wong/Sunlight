# 隐私口径 · Sunlight 的联网边界

> 适用版本：`0.9.7`（公开构建；0.9.7 公开构建不含 `weatherCity`/天气路径，天气随 0.9.7 之后的版本发布）。
> 规则只有一条：**默认零出网；任何例外都必须同时满足「用户显式打开总开关」+「主机在白名单里」两条。**

## 1. 默认值

首次安装写入 `data.json` 的隐私设置：两个开关默认 `false`，天气城市默认空串：

| 设置项 | 默认值 | 含义 |
|---|---|---|
| `privacy.networkEnabled` | `false` | 总开关。关闭时**一次请求都不发**；下层 `privacy.ouraEnabled` 即使被写成 `true` 也无效 |
| `privacy.ouraEnabled` | `false` | Oura 直连开关，默认关；开启需要二次确认并在库内 `DECISIONS.md` 留痕 |
| `privacy.weatherCity` | `""` | 天气城市（源码树/下一次发布；0.9.7 公开构建不含该键）。空串 = 不取天气、不发请求；老 `data.json` 缺键时补空串 |

## 2. 全部出网目标（源码树 4 类；0.9.7 公开构建只启用 1–3）

| # | 主机 | 端口/协议 | 默认状态 | 用途 | 放行条件 |
|---|---|---|---|---|---|
| 1 | `api.ouraring.com` | `https` / 443 | **内置但默认不可用** | Oura API v2（睡眠/准备度等）；直连为实验能力（默认关闭、需二次确认），推荐用导出文件导入 | `networkEnabled=true` **且** `ouraEnabled=true` |
| 2 | 自定义主机列表 | 仅 `https` | **默认空列表** | 由宿主注入的自定义主机（预留的代理/中转入口；0.9.7 没有对应设置项） | `networkEnabled=true` **且** 主机在注入列表内 |
| 3 | 用户剪藏目标主机 | 仅 `http`/`https` | 无请求（只在用户主动发起剪藏时） | 网页捕捉：按用户给出的 URL 抓取该页正文/标题，用于站点模板渲染 | `networkEnabled=true` **且** 用户执行剪藏动作 |
| 4 | `api.open-meteo.com` | `https` / 443 | **0.9.7 公开构建未接入**（源码树已接入；下一次发布生效） | 日记天气 / 文件夹模板 `{{weather}}`；只发送经纬度 + 日期 | `networkEnabled=true` **且** `privacy.weatherCity` 能解析为内置城市或 `lat,lon` |

天气路径的本地化说明（源码树/下一次发布口径）：城市名在本地内置表解析（45 个中国城市，支持 `北京`/`北京市` 与 `31.23,121.47`），
**不调用任何地理编码/搜索服务**；请求只携带经纬度与日期，不带城市名、库路径或用户标识。
`privacy.weatherCity` 只存本机 `data.json`。

白名单比较规则：主机名比较，大小写不敏感、端口不参与比较、**只接受 `https`**；
`http` / `file` / `data` / 非 URL 字符串一律在发请求前拒绝。剪藏路径另限制为 `http`/`https`。

## 3. 零出网口径与零遥测声明

1. **唯一联网决策点**：Life OS 的联网请求全部经过同一个 `NetworkGuard.request()`：
   开关 → 白名单 → 计数 → 注入的传输函数。`src/features/life-os/**` 里没有任何
   `requestUrl(` / `fetch(` / `XMLHttpRequest` 直接调用。
2. **全仓出网白名单**：全仓库只有两处直接调用 `requestUrl`：
   - 装配层把 `requestUrl` 注入 `NetworkGuard` 与天气传输的唯一注入点（天气传输仅源码树/下一次发布）；
   - 网页捕捉（剪藏）抓页，它自己按 `privacy.networkEnabled` 门控。
   除此之外新增任何 `requestUrl(` / `fetch(` 调用都会让单测失败。天气走可注入的传输函数（源码树/下一次发布），
   不是第三处直接调用点；`networkEnabled=false` 或 `weatherCity` 为空/无法解析时，传输函数不会被调用。
3. **判定顺序固定**：`privacy.networkEnabled` → （Oura 路径）`privacy.ouraEnabled` → `https`
   → 白名单 → **计数** → 发请求。任何一步否决都在传输函数之前返回，`requested` 计数保持 `0`。
4. **四项零出网能力**：Life OS 看板渲染、Oura 导出文件导入（JSON/CSV）、手改日记、关闭直连，
   全程不触发 `requestUrl`（默认设置下 `requested = 0`，且无 DNS 解析）。
5. **失败也不重试出网**：解析失败、断网、白名单外主机都只返回提示，不写半截数据、不重试、
   不改设置。天气失败只降级为空值（不重试，2000ms 超时）。
6. **零遥测**：本插件**不收集任何遥测数据**——没有崩溃上报、没有使用统计、没有
   Google Analytics / Sentry / `analytics` 上报点，不向任何第三方发送库内容、文件路径或用户标识；
   没有远程配置、动态广告或自更新下载。`main.js` 的 `sentry|ga\(|analytics` 大小写敏感扫描命中 0
   （大小写不敏感时的 `Ga(` 是 esbuild 压缩后的本地函数名，不是 Google Analytics）。
7. **只在用户动作时出网**：Oura 直连由用户显式开启并触发；剪藏只在用户执行剪藏 / URI 导入时抓页；
   天气只在新建日记或套用含 `{{weather}}` 的模板时尝试一次（且须开网 + 城市可解析）；
   没有后台轮询或定时上报。

## 4. 数据落点

- Oura 值写进库内日记 frontmatter（`Journal/YYYY-MM-DD.md`）：`sleep_hours`
  （0–24，一位小数）、`readiness`（未知键原样保留）、`source: oura`、`oura_source_hash`（判重指纹）。
- 导入台账：库内 `Sunlight/oura-imports.json`，**只存 sha256 与条数**，不存健康数值。
- 剪藏结果写进库内 `Clips/*.md`（正文、URL、站点模板字段），不外发。
- 插件 `data.json` 只存设置位（源码树/下一次发布含 `privacy.weatherCity`），**不存 Oura 数据、不存天气结果**。

## 5. 用户可执行的关闭方式

1. 关 `privacy.ouraEnabled` → 直连不再被放行（导出导入不受影响）。
2. 关 `privacy.networkEnabled` → 所有出网路径立即归零（Oura、剪藏、自定义主机、天气），无需重启。
3. 清空 `privacy.weatherCity`（源码树/下一次发布）→ 天气与 `{{weather}}` 直接返回空串，不发请求（总开关可保持开启）。
4. 不主动执行剪藏 → 不产生任何网页抓取；已导入内容留在库内，可自行删除。
5. 想彻底零出网：保持 `privacy.networkEnabled=false`（默认值）、`privacy.ouraEnabled=false` 且
   `privacy.weatherCity=""`（源码树/下一次发布），`requested` 恒为 `0`。
