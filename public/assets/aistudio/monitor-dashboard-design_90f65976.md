# 监控面板设计文档 (v5 — 纯 Node.js / CommonJS / 无数据库 / 文件存储 / SSL 证书监控 / ntfy 通知)

## 0. 技术约束（硬性）
- **运行时**：Node.js 26（本工程运行环境）。
- **模块规范**：**全部使用 CommonJS**（`require` / `module.exports`），`package.json` 中 `"type": "commonjs"`；不使用 ESM `import/export`、不使用顶层 `await`（需要时用 `main().catch(...)` 包裹）。
- **后端**：仅 Node 标准库（`node:http`、`node:fs`、`node:path`、`node:crypto`、`node:dns`、`node:tls`、`node:net`），**不使用 Express/Koa/Nest/任何 ORM**。
- **前端**：原生 HTML + CSS + 普通 `<script>`（非 module），**无 React/Vue/Vite/webpack**，**无 build**。
- **依赖**：`dependencies` 为空，不需要 `npm install`。
- **数据库**：**完全不使用**。全部数据以文件形式存储（JSON / JSONL），进程内维护内存副本。
- **配置**：全部通过**配置文件**读取，不使用环境变量与命令行参数。服务端主配置 `config.json`、通知配置 `ntfy.json`（独立）、各服务器端侧配置（Linux `/etc/monitor-agent/config.json`、Windows `C:\monitor-agent\config.json`、macOS `~/.monitor-agent/config.json`）、业务服务侧 `monitor.json`。
- **通知**：**自建 ntfy 实例**（`https://ntfy.example.com/<topic>`，需 access token），用原生 `fetch` 实现，**所有报警文案为中文**；通知配置单独存放在 `ntfy.json`。
- **启动**：`node server.js` → 打开 `http://localhost:8787`。
- **图表**：手写 SVG 折线，无 ECharts。

---

## 1. 总体架构
```
┌────────────────────────────┐   HTTP 上报 / 主动探测   ┌──────────────────────────┐
│ agents/                    │ ───────────────────────▶ │  server.js (node:http)   │
│  linux.js / windows.js     │                          │  路由 + API + 定时扫描     │
│  mac.js   (VPS 上报)       │                          │  · 每 10 秒扫 VPS/服务    │
│  util.js  (业务服务上报)    │ ◀─────────────────────── │  · 网站巡检（轮次间隔 3 分钟）│
└────────────────────────────┘                          └────────────┬─────────────┘
                                                                      │
                                              ┌───────────────────────▼────────────────────┐
                                              │  运行时状态                                │
                                              │  · VPS / 服务目标：仅内存，重启清空          │
                                              │  · 最近上报、告警事件：内存 + 文件          │
                                              └───────────────────────┬────────────────────┘
                                                                      │
                                    ┌─────────────────────────────────▼──────────────────┐
                                    │  文件存储 data/（自动创建）                        │
                                    │  网站清单 / SSL 证书缓存 / 告警事件（保留 24 小时）│
                                    └─────────────────────────────────┬──────────────────┘
                                                                      │
                                                     ┌────────────────▼─────────────┐
                                                     │  ntfy 通知（自建实例，中文文案）  │
                                                     └──────────────────────────────┘
```

**配置来源**
- `config.json`：端口、两把 API Key、阈值——启动时读取一次。
- `ntfy.json`：自建 ntfy 实例地址与密钥——启动时读取一次。
- 客户端侧：VPS 的 `config.json`（serverUrl / name / vps_key）、服务的 `monitor.json`（serverUrl / service_key；服务名由 `report()` 给出）。

**两条数据流**
1. **上报流**：VPS 端脚本与业务服务（util.js）把状态 POST 给服务端 → 校验 API Key → 写入运行时状态 → 规则判定 → ntfy 通知。
2. **探测流**：服务端自己定时探测网站连通性与 SSL 证书到期 → 同样的规则判定与通知。

---

## 2. 目录结构（精简）
```
monitor/
  server.js            # 服务端入口（HTTP 服务 + 调度器）
  config.json          # 主配置（端口、vps_key、service_key、阈值）
  ntfy.json            # 通知配置（自建 ntfy 实例地址与密钥）
  data/                # 运行时数据目录（自动创建）
  public/              # 前端静态文件（index.html / app.js / style.css）
  agents/
    linux.js           # Linux 端上报脚本
    windows.js         # Windows 端上报脚本
    mac.js             # macOS 端上报脚本
    util.js            # 业务服务通用监控 util（拷给其他工程用）
    sample_service.js  # 示例服务，演示 util.js 的用法
    monitor.json       # util.js 的配置文件（serverUrl / name / service_key）
```
**说明**
- 上面列出的是**必须存在**的文件；服务端内部逻辑（路由、存储、规则、探测、通知发送）可自行组织成一个或多个模块，命名与拆分方式不限，只要 `server.js` 能启动并提供文中约定的 API 即可。
- `data/` 下的具体文件（网站清单、SSL 缓存、告警事件等）由程序按 §4 的约定自动生成，无需手工创建。
- `agents/` 下的端侧脚本按需分发：Linux/Windows/macOS 三选一或多个；`util.js` + `monitor.json` 拷进业务服务目录。
- 各脚本独立运行：`node server.js`、`node agents/linux.js`、`node agents/sample_service.js`。

---

## 3. 配置文件（只保留关键项）
### 3.1 `config.json`（服务端主配置）
只放**需要按环境调整**的项；调度频率等固定参数写在代码常量里，不进配置文件。

```json
{
  "server": {
    "host": "127.0.0.1",
    "port": 8787,
    "adminToken": "change-me",
    "vps_key": "ak_live_xxxxxxxx",
    "service_key": "ak_live_yyyyyyyy",
    "dataDir": "./data"
  },
  "thresholds": {
    "usagePct": 90,
    "consecutiveHits": 2,
    "siteFailStreak": 3,
    "alertCooldownSec": 86400,
    "sslWarnDays": 30,
    "successStatuses": ["OK", "Success", "Done"]
  }
}
```

| 字段 | 作用 |
|---|---|
| `server.host/port` | 监听地址与端口 |
| `server.adminToken` | 管理接口（写操作）鉴权 |
| `server.vps_key` | **VPS 节点上报专用密钥**（linux.js / windows.js / mac.js 使用） |
| `server.service_key` | **业务服务上报专用密钥**（util.js 使用） |
| `server.dataDir` | 数据目录 |
| `thresholds.usagePct` | CPU / 内存 / 磁盘 / 目录的使用率阈值（90） |
| `thresholds.consecutiveHits` | VPS 指标连续几次命中才告警（2） |
| `thresholds.siteFailStreak` | 网站连续失败几次才告警（3） |
| `thresholds.alertCooldownSec` | 同一对象 24 小时只告警一次 |
| `thresholds.sslWarnDays` | 证书剩余不足多少天告警（30） |
| `thresholds.successStatuses` | 服务上报的成功状态白名单 |

**两把 Key 的分工**：用哪把 Key 上报，就决定这个目标被归为 **VPS** 还是**服务**——不需要在请求里额外声明类型，也不存在跨类型误用。

**写在代码常量里、不进配置文件的固定参数**（需要调整时改代码即可）：
- VPS / 服务扫描间隔：10 秒
- 心跳超时：120 秒（超过即判离线）
- 离线告警延迟：300 秒（离线 5 分钟才告警）
- 网站检查：**本轮结束后等 180 秒（3 分钟）**再开始下一轮
- 站点请求超时：10 秒；上报请求超时：8 秒
- 告警保留：24 小时内最多 100 条；始终保留最近 10 条带 desc 的告警（§4.4）
- 内存中每节点保留最近采样：60 条（仅用于连续命中判定，不落盘）
- 自定义目录测量：每 10 分钟一次（独立挂载用 `statfs` 直接读，普通目录用 `du -sb`），`du` 超时 60 秒
- 目录数据新鲜度：缓存超过 15 分钟视为 stale，跳过该项判定
- 恢复通知节流：同一节点 60 分钟（3600 秒）内最多一条

### 3.2 `ntfy.json`（通知配置，独立文件）
```json
{
  "enabled": true,
  "baseUrl": "https://ntfy.example.com",
  "topic": "vps_alerts",
  "token": "tk_xxxxxxxx"
}
```
- `enabled`：总开关；`baseUrl`：自建 ntfy 实例地址；`topic`：**唯一主题，默认 `vps_alerts`**；`token`：access token（发送时作为 `Authorization: Bearer`）。
- 所有级别的告警（warning / critical / 恢复、启动成功）都发到同一个主题，靠标题前缀与图标区分。
- 文件缺失时自动创建模板（`token` 留空）并提示；`token` 为空时通知静默失败但不影响监控。
- **启动时读取一次**，修改后需重启服务端生效。

### 3.3 配置加载规则
- `config.json` 与 `ntfy.json` **各在启动时读取一次**，不做热重载；改完重启生效。
- 缺失字段用默认值补齐；`vps_key` / `service_key` 缺失或为空 → 对应类型的所有上报都会被拒（401），并打印醒目日志。
- 配置文件含密钥，建议加入 `.gitignore`，Linux 下 `chmod 600`。
- 服务端内部模块自行组织，只需对外提供 `config` 与 `ntfyConfig` 两个只读对象。

---

## 4. 文件存储设计
### 4.1 通用能力（由内部存储模块实现）
- `readJson(file, fallback)`：不存在则创建并返回 fallback。
- `writeJsonAtomic(file, data)`：写 `file.tmp` → `fs.renameSync`（同目录保证原子），防止进程被杀写坏文件。
- 写操作串行化：模块内 Promise 队列，避免并发写互相覆盖。
- 内存先改 + 50ms 防抖批量落盘；SIGINT/SIGTERM 时强制 flush。

### 4.2 各文件职责
| 文件 | 内容 | 写入 |
|---|---|---|
| `sites.json` | ★ 网站清单 | 原子覆盖 |
| `ssl.json` | ★ SSL 证书信息与到期倒计时 | 原子覆盖 |
| `incidents.json` | 告警事件 | 原子覆盖 |

### 4.3 持久化策略（★ VPS 与服务信息不持久化）
**结论：VPS 与服务（service）目标信息不落盘，服务端重启后全部清空。**

| 数据 | 是否持久化 | 重启后行为 | 说明 |
|---|---|---|---|
| VPS 目标 | **否** | **全部清空** | 仅存在内存中，不落盘 |
| 服务目标 | **否** | **全部清空** | 同上 |
| VPS / 服务的上报记录 | 否 | 随内存目标一起清空 | 只在内存里保留最近若干次采样，用于实时显示，不落盘 |
| 网站清单（sites.json） | 是 | 保留 | 用户配置的监控对象不应丢失 |
| SSL 证书缓存（ssl.json） | 是 | 保留 | 避免重启后重复握手 |
| 告警事件（incidents.json） | 是 | 保留 | 按 §4.4 保留策略清理；每条告警自带 `nodeType` + `nodeName`，重启后据此重建关联（§4.5） |

- **内存态目标的工作方式**：
  1. 服务端启动后，内存中的目标列表为空。
  2. VPS 端脚本 / 业务服务首次携带合法 Key 上报时，**自动创建**对应目标——无需预先在 UI 里添加，也无需注册接口。
  3. Key 写在服务端 `config.json` 中、不会因重启丢失，因此节点重启后第一次上报即可自动重建目标，无需人工干预。
  4. 页面在重启后到节点重新上报之前显示「暂无数据 / 等待上报」。
  5. 每个目标在内存中只保留最近 60 次采样（供「连续两次」判定与实时数值显示），不落盘。
- **告警事件按 §4.4 策略清理**：24 小时内最多 100 条，并且始终保留最近 10 条带 `desc` 的告警。
- **为什么这样设计**：VPS 与服务的存在性完全由「它们是否还在自己上报」决定，重启后自动重建，天然避免残留僵尸目标。
- **网站 / 证书** 则相反：它们是用户主动配置的对象，必须持久化。
- UI 上「VPS」「服务」两个页面在无数据时提示：「等待上报（重启后需重新上报）」。

### 4.4 告警记录保留策略（★）
`incidents.json` 的清理规则：**优先保住带 desc 的最近 10 条**，其余按 24 小时窗口 + 100 条上限收敛。

**规则（自上而下执行）**
1. **保护集**：所有**带 `desc`（有说明文本）的告警**中，按 `openedAt` 倒序取**最近 10 条**，无条件保留——即使它们已超过 24 小时。
2. **24 小时窗口**：其余告警中，`openedAt` 在 **24 小时内**的保留。
3. **100 条上限**：24 小时窗口内的告警**最多保留 100 条**，超出时从最旧的一条开始丢弃。
4. **兜底清理**：既不在保护集、又超过 24 小时的告警，删除。

**执行时机**
- 每次新增/更新 incident 时触发一次清理（写入前先算保留集合）。
- 服务端启动时也执行一次，清理历史遗留记录。

**效果举例**
- 24 小时内产生了 150 条告警 → 保留 24 小时内最新的 100 条 + 其中带 desc 的最近 10 条（若这 10 条已在 100 条内则不额外增加，总数仍是 100）。
- 昨天有 3 条带 desc 的告警（已超 24 小时）→ 这 3 条仍保留在面板上。
- 面板上始终能看到「最近 10 条带说明的告警」，便于回溯具体原因（如 `Fail to send to user.`）。

**字段**：
```json
{
  "id": "i_xxx",
  "nodeType": "vps",
  "nodeName": "vps-hk-01",
  "ruleKey": "cpu",
  "severity": "warning",
  "status": "open",
  "openedAt": 0,
  "resolvedAt": null,
  "resolvedReason": null,
  "value": 92.3,
  "desc": "Fail to send to user.",
  "lastNotifiedAt": 0,          // 本次告警推送时间；未推送则为 null
  "notified": true,             // 本次异常是否真的发出过告警（决定恢复时是否可能发通知）
  "resolvedNotifiedAt": null    // 恢复通知实际发出时间；未发则 null
}
```

### 4.5 重启收敛：内存目标与持久化告警的对账（★）
VPS / 服务目标重启清空，但 `incidents.json` 里的 `open` 记录是持久的。为避免「页面永远挂着一条 open、节点其实早已恢复」的僵尸告警，**每条 incident 必须自带节点身份，服务端启动时做一次收敛**。

**incident 的节点身份字段**
| 字段 | 说明 |
|---|---|
| `nodeType` | `vps` / `service` / `site` / `ssl` |
| `nodeName` | VPS / 服务为上报的 `name`；网站为 `siteId`；SSL 为 `host` |
| `ruleKey` | 触发该告警的具体指标（如 `cpu` / `status` / `daysToExpire`），用于同一节点同一指标复用一个 incident |
| `status` | `open` / `resolved` |
| `resolvedReason` | `recovered` / `site_deleted` / `restart_orphan` / `expired` |

**启动收敛流程（server.js 启动时，加载 incidents 后、启动扫描前执行一次）**
1. **VPS / service 的 open 告警**：启动时内存节点列表必为空 → 无法确认异常是否仍在持续 → 一律标记为 `resolved`，`resolvedReason = 'restart_orphan'`，`resolvedAt = 启动时间`。
   - **不发恢复通知**（未知真实状态，避免误报「已恢复」）。
   - 节点下次上报后，规则引擎正常重新判定：
     - 仍然异常 → 新建 incident（`status = open`）；若仍在 24 小时冷却内，只更新页面、不推送 ntfy；
     - 已恢复 → 不新建，页面显示「已恢复」。
   - 效果：重启瞬间不会残留 open 告警，页面状态与内存节点一致。
2. **site 的 open 告警**：`sites.json` 是持久化的 → 检查 `nodeName`（siteId）是否仍在清单中：
   - 存在 → 保留 `open`，等本轮巡检重新判定（失败计数已归零，需重新累计 3 次才会再次告警）。
   - 不存在 → 标记 `resolved`，`resolvedReason = 'site_deleted'`，不发通知。
3. **ssl 的 open 告警**：检查 `nodeName`（host）是否仍被任一网站引用：
   - 是 → 保留 `open`，下一轮巡检刷新；
   - 否 → 标记 `resolved`，`resolvedReason = 'site_deleted'`。
4. **过期兜底**：`open` 且 `openedAt` 早于 24 小时且不属于 §4.4 保护集的 → 标记 `resolved`，`resolvedReason = 'expired'`。

**页面展示口径**
- 只把 `status = open` 的告警显示为「未恢复」；`resolved` 一律按历史处理。
- 页面上新增一个「节点状态」列：`open` 告警但对应节点不在内存中（理论上不应出现，出现即视为数据异常）→ 显示为「已失联（待上报）」，不作为当前故障计数。

**24 小时冷却的存放位置（澄清 §7.6 / §8.6）**
- **冷却按节点（`nodeType + nodeName`）计算，但不在节点对象上存字段**——节点是内存态、重启即丢。
- 唯一持久来源是 `incidents[]` 的 **逐条 `lastNotifiedAt`**：
  ```
  节点上次推送时间 = max(该节点所有 incident 的 lastNotifiedAt)
  ```
- 判定是否推送时：若 `now - 节点上次推送时间 < alertCooldownSec` → 抑制推送（仍创建/更新 incident）。
- 启动时不需要额外重建表：读取 incidents 后用一次 `group by nodeType+nodeName` 的 `max(lastNotifiedAt)` 即可得到冷却基线；重启不会重置冷却。
- 同一节点不同异常项（如 CPU 超限 + 离线）共用这条告警冷却基线。
- **恢复通知单独计算**：`recoveryCooldownSec = 3600`，按节点维度，取该节点所有 incident 的 `resolvedNotifiedAt` 最大值作为基线；与告警冷却互不影响。

## 5. 网站监控（★）
### 5.1 清单结构 `data/sites.json`
清单**只存名称与 URL**——加进来的网站就是要监控的网站，没有开关、没有每站独立配置。

```json
{
  "sites": [
    { "id": "s_8f2a", "name": "Foxtrex 首页", "url": "https://foxtrex.com" },
    { "id": "s_9c31", "name": "Foxtrex Bridge API", "url": "https://api.foxtrex.com/bridge?address=abc" }
  ]
}
```
| 字段 | 说明 |
|---|---|
| `id` | 内部标识，添加时自动生成 |
| `name` | 展示名；可留空，留空时自动取 URL 的 host |
| `url` | 监控地址，必须是 http/https |

> `https://foxtrex.com` 与 `https://api.foxtrex.com/bridge?address=abc` 是**两个独立条目**：各自做连通性检查。SSL 证书按**主机**独立检查（两个 host 可能是不同证书、不同 CDN），因此到期倒计时也各自一条。

**运行状态不入清单**：最近状态码、延迟、连续失败次数、最近检查时间等一律放内存（按 `id` 索引），页面实时展示，不写回 `sites.json`。

**`failStreak`（连续失败次数）存在内存里**，服务端重启后归零——重启后需要重新累计 3 次才会再次告警。已产生的告警记录（`incidents.json`）保留 24 小时，两者互不影响。

### 5.2 添加网站
- **UI**：`/sites` 页顶部「+ 添加网站」→ 模态表单，只有两个输入框：**名称**、**URL**。
- **API**：
```
POST /api/v1/sites
{ "name": "Foxtrex Bridge API", "url": "https://api.foxtrex.com/bridge?address=abc" }
```
- **处理逻辑**：
  1. 校验 URL：`new URL(url)`，protocol 必须是 http/https，否则 400。
  2. `host = url.hostname.toLowerCase()`（用于 SSL 证书归组）。
  3. `name` 留空时自动取 host；同 URL 已存在返回 409。
  4. 生成 `id`、原子写 `sites.json`、返回完整条目。
  5. 立即把它排到队尾，下一轮巡检优先检查（无需等待 3 分钟间隔）。
- **不做的事**：不加 enabled / 间隔 / 超时 / 期望状态码 / 关键字 / DNS 开关 / SSL 开关等任何可调项。

### 5.3 删除网站
- **UI**：每行「删除」→ 二次确认 → `DELETE /api/v1/sites/:id`。
- **删除逻辑**：
  1. 从 `sites.json` 移除并原子写。
  2. 若该 host 在 `ssl.json` 中已**不被任何剩余网站引用** → 删除对应 SSL 记录。
  3. 该网站关联的 `open` incident 标记 `resolved`（原因：网站已删除），不再告警。
  4. 清除其内存运行状态；下一个扫描周期自然不再检查。

### 5.4 扫描方式：单个任务，依次执行
- **服务端只启动一个网站监控任务**：**本轮全部检查结束后，再等 3 分钟开始下一轮**（链式调度，不是固定周期触发）。因此实际间隔 = 本轮耗时 + 3 分钟；网站多、某站慢都不会导致任务堆积或漏轮。
- **与「立即检查」共用一把运行锁**，不会出现两轮并发（详见 §5.4.1）。
  - **不是每个网站一个定时器**：网站数量变化不影响定时器数量，也不会因为某个站点慢而堆积任务。
  - 全部网站检查完即结束本轮；单站耗时过长不阻塞后续（超时上限 10 秒，代码常量）。
- **每轮对每个网站执行**：
  1. HTTP 连通性检查（状态码、延迟、失败原因）。
  2. SSL/TLS 握手并读取证书信息（同一轮内完成，见 §6）。
- **失败判定**：DNS 失败 / TCP 超时 / TLS 握手失败 / HTTP 状态码不是 200 / 请求异常。
- **连续 3 次失败才告警**（`failStreak >= 3`）：
  - 标题 `🔴 网站连接失败 · Foxtrex Bridge API`
  - 正文 `网站「Foxtrex Bridge API」（https://api.foxtrex.com/bridge?address=abc）已连续 3 次访问失败，最近一次失败原因：HTTP 500，最近状态码：500，最近延迟：—，请检查服务状态。`
- 中途任意一次成功 → `failStreak` 清零、incident 关闭；仅当该 incident 曾真正推送过告警（`notified = true`）且不在恢复节流窗口内时，才发送恢复通知（见 §9）。
- `failStreak` 存在内存（按 siteId），重启后归零；因此重启后需重新累计 3 次失败才再次告警。
- **24 小时只告警一次**：同一网站（siteId）触发告警后，24 小时内不再推送 ntfy；期间仍更新 `failStreak` 与页面状态。恢复通知同样受「配对 + 60 分钟节流」约束（见 §9）。
- 一个网站检查失败不影响同批次其它网站，也不影响 VPS / 服务监控。

### 5.4.1 巡检互斥与「立即检查」
网站巡检与手动触发**共用同一把运行锁**，任何时刻最多只有一轮在跑。

- **状态机**：`running`（本轮进行中）/ `idle`（等待下一轮）。
- **自动巡检**：3 分钟等待结束后，若 `running` 则跳过本次触发（不会叠加）；否则置 `running` 开始一轮，结束后置 `idle` 并重新计时 3 分钟。
- **`POST /api/v1/sites/check-now`**：
  - `idle` → 立即置 `running` 开始一轮，返回 `202 { started: true }`。
  - `running` → **不并发执行**，只置 `pending = true`，返回 `202 { started: false, queued: true }`；当前轮结束后**立即补做一轮**（多次点击合并为一次）。
  - 补做轮同样走 `running` 锁；补做结束后才恢复 3 分钟间隔计时。
- **写操作串行化**：`ssl.json`、内存 `failStreak`、incident 的写入只在持锁的那一轮内发生，避免并发覆盖。
- **单站点级也不需要额外锁**：一轮内按清单顺序串行检查，同一站点天然不会并发。
- **超时保护**：若一轮因异常卡住（理论上不应发生，单站有 10 秒超时），设 10 分钟看门狗，超时强制释放锁并记错误日志，下一轮照常开始。

### 5.5 连通性检查实现要点
- `fetch(url, { method:'GET', redirect:'follow', signal: AbortSignal.timeout(10000) })`
- 记录 `statusCode`、`latencyMs`（`performance.now()`）；期望状态码固定为 **200**（不提供站点级配置）。
- 判定：`ok = statusCode === 200 && 请求无异常`。
- 失败原因分类：`dns_error` / `tcp_timeout` / `tls_error` / `http_error` / `invalid_url`，用于 UI 展示原因。
- 结果只更新内存状态（最近状态、最近状态码、最近延迟、失败原因、连续失败次数、最近检查时间）。

## 6. SSL 证书到期监控（★）
> 只监控 **SSL/TLS 证书有效期**，不涉及域名注册、续费、WHOIS/RDAP。

### 6.1 SSL 记录结构 `data/ssl.json`
> SSL 检查**不单独起任务、不单独定时**：在网站监控的同一个巡检循环里，对每个网站的主机做一次 TLS 握手，顺带刷新证书信息。
```json
{
  "ssl": {
    "foxtrex.com": {
      "host": "foxtrex.com",
      "port": 443,
      "siteIds": ["s_8f2a"],   // 由网站清单推导，删除网站时同步清理
      "issuer": "Let's Encrypt",
      "subject": "CN=foxtrex.com",
      "validFrom": "2026-09-20T00:00:00.000Z",
      "validTo": "2026-12-21T23:59:59.000Z",
      "daysToExpire": 19,
      "status": "expiring",
      "lastCheckedAt": 0,
      "lastError": null
    },
    "api.foxtrex.com": {
      "host": "api.foxtrex.com",
      "port": 443,
      "siteIds": ["s_9c31"],
      "issuer": "Amazon",
      "validTo": "2027-03-04T12:00:00.000Z",
      "daysToExpire": 92,
      "status": "ok",
      "lastCheckedAt": 0
    }
  }
}
```

### 6.2 采集方式（TLS 探测）
- `tls.connect({ host, port:443, servername: host, rejectUnauthorized:false })` → 握手成功后 `socket.getPeerCertificate()`。
  - 用 `rejectUnauthorized:false` 是为了**证书已过期/自签时仍能读到证书信息**，便于展示到期状态，而不是直接失败。
  - 另做一次 `rejectUnauthorized:true` 的连接判断链路是否真的可用（区分「证书无效」与「证书即将过期」）。
- 读取字段：`issuer.O`、`subject.CN`、`valid_from`、`valid_to`。
- `daysToExpire = floor((validTo - now) / 86400000)`。
- 每轮刷新后写入 `ssl.json`（原子覆盖，按 host 键）。
- 若站点 URL 走非 443 端口，使用 URL 中的端口。

### 6.3 状态分级与告警
| 条件 | status | 级别 |
|---|---|---|
| `daysToExpire > 30` | `ok` | — |
| `0 < daysToExpire <= 30` | `expiring` | **warning（剩余不足 30 天即报警）** |
| `daysToExpire <= 0`（已过期） | `expired` | critical |
| 握手失败 / 无证书 | `error` | warning |

- 规则只有一条线：**证书剩余不足 30 天就报警**（`thresholds.sslWarnDays`），不再分多级；已过期单独按 critical 处理。
- 告警文案：`🟠 SSL 证书即将过期 · api.foxtrex.com` / 正文 `主机 api.foxtrex.com 的 SSL 证书将在 12 天后过期（到期时间 2026-12-14），剩余时间已不足 30 天，请及时续签。`
- **去重与防抖**：同一 host 同一异常只保留一个 incident；恢复正常时，若该 incident 曾推送过告警且不在恢复节流窗口内，才发 🟢 恢复通知。**告警推送受 24 小时冷却限制，恢复推送按 §9 节流**。
- **检查频率 = 网站监控的循环**（每轮一次握手，代价很低），没有独立的 SSL 定时器；新建网站随该轮一并检查；UI 的「立即检查全部」同时刷新证书信息。
- **每个 host 独立**：即使同属一个注册域，证书可能由不同 CA 签发、有效期不同，因此分别记录与告警。

---

## 7. VPS 监控（★）
### 7.1 架构
三套端侧脚本共用同一套采集逻辑，只是平台差异部分分开实现：

```
agents/
  linux.js           # Linux 入口（读 /etc/monitor-agent/config.json）
  windows.js         # Windows 入口（读 C:\monitor-agent\config.json）
  mac.js             # macOS 入口（读 ~/.monitor-agent/config.json）
```
- 三个入口只负责「**确定本平台配置文件路径 + 平台特有指标**」，其余（采集、上报、重试）逻辑一致。
- 都支持 `node linux.js` 直接运行，无需 build、无依赖。

### 7.2 端侧配置文件（每个服务器一份）
Linux：`/etc/monitor-agent/config.json`；Windows：`C:\monitor-agent\config.json`；macOS：`~/.monitor-agent/config.json`。

```json
{
  "serverUrl": "http://127.0.0.1:8787",
  "name": "vps-hk-01",
  "vps_key": "ak_live_xxxxxxxx",
  "intervalSec": 30,
  "diskDirs": [
    { "path": "/var/lib/xrpld/db", "thresholdG": 20, "name": "xrpld-db" }
  ]
}
```
- `intervalSec`：**上报周期（秒）**，由配置文件指定，不同机器可不同（建议 30~60 秒，必须 < 120 秒，否则会被判离线）。
- 上报超时等实现细节为代码常量（8 秒），不出现在配置文件里。
- `diskDirs`：**可选**的自定义目录监控，每项含路径与该目录的容量阈值（GB）。示例 `/var/lib/xrpld/db` 阈值 20G。**大多数服务器不配置这一项**（留空数组即可），只有个别机器需要盯特定目录。
- 目录测量是**低频后台任务**（每 10 分钟一次，独立挂载则直接读分区用量），不会拖慢 30 秒一次的主上报。若目录是区块链库这类超大目录，**强烈建议把它做成独立挂载点**，这样监测开销接近 0。
- 系统盘使用率始终上报，统一按全局阈值 90 判定，**不单独配置**；与自定义目录告警完全独立。
- `vps_key`：与服务端 `config.json` 的 `vps_key` 一致。**服务端每次上报都会校验 Key**，不匹配返回 401，该次上报不入库、不更新心跳（会继续被判为离线）。

### 7.3 上报内容（必须包含 CPU、内存、磁盘）
```json
{
  "name": "vps-hk-01",
  "ts": 1764643200000,
  "ok": true,
  "metrics": {
    "cpu": 37.5,
    "cpuCores": [22.1, 35.0],
    "load1": 1.82,
    "mem": 63.1,
    "memTotalG": 15.6,
    "memUsedG": 9.8,
    "disk": 71.2,
    "diskTotalG": 78.0,
    "diskUsedG": 55.5,
    "dir:xrpld-db": {
      "path": "/var/lib/xrpld/db",
      "mode": "mount",                 // mount | du
      "dirSizeG": 18.2,                // mount 模式=该分区已用；du 模式=目录内容大小
      "thresholdG": 20,
      "pct": 91.0,
      "alertAtG": 18.0,
      "measuredAt": 1764642600000,     // 本次测量完成时间（来自缓存时可能早于 ts）
      "measureAgeSec": 45,             // 距测量的秒数，用于判断数据是否新鲜
      "exists": true
    },
    "uptime": 864000,
    "netRx": 12345,
    "netTx": 6789,
    "hostname": "vps-hk-01",
    "platform": "linux"
  }
}
```
- `cpu` / `mem` / `disk` 三个**必填**，缺失即视为无效上报。
- 自定义目录指标 key 固定前缀 `dir:`，后接 `name`（未配 name 时用路径 sanitized）。
- **目录告警只看该目录对应的用量**：`pct = dirSizeG / thresholdG * 100`，达到 `thresholds.usagePct`（90）即告警。例：配置 20G → 告警线为 **18G**。
- `mode` 表示数据来源：`mount` = 目录是独立挂载点，直接读分区用量；`du` = 目录内容大小（低频测量 + 缓存）。
- **与系统盘无关**：`disk`（系统分区使用率）与 `dir:*`（目录大小）是两个独立指标，各走各的规则。
- 未配置目录的机器，上报中不含任何 `dir:*` 字段，规则引擎自然跳过。

### 7.4 跨平台采集实现要点
**CPU（必须用「两次采样差值」，不能读累计值）**
- **通用算法**：先取一次快照 → 等待固定间隔（如 500 毫秒）→ 再取一次 → 按 `Δbusy / Δtotal` 计算使用率。**只采一次得到的都是开机以来的累计值，不能直接用。**
- Linux：`/proc/stat` 读 `cpu` 行的 user/nice/system/idle/iowait/irq/softirq，两次快照求差值。
- Windows：`Get-CimInstance Win32_Processor | Select-Object LoadPercentage`（`child_process.execFile` 调 PowerShell）。`LoadPercentage` 本身就是瞬时值，无需差值；**不再使用已弃用的 `wmic`**。
- macOS：`top -l 2 -n 0 -stats cpu | tail -1` —— **`-l 2` 取第二帧**（首帧是开机以来累计值，不准）；只解析固定的 `CPU usage: x% user, y% sys, z% idle` 行。
- macOS 备选：`os.cpus()` 两次采样差值（不依赖 `top` 输出格式）。
- `vm_stat` **不用于 CPU**，只用于内存；解析时按行首英文标签匹配（`Pages active` / `Pages wired down` / `Pages free` 等），不依赖本地化输出，页面大小取 `vm_stat` 首行的 `page size of N bytes`。

**内存（单次快照即可，无需差值）**
- 通用：`os.totalmem()` / `os.freemem()` → `mem = (total-free)/total*100`。
- Linux 优先 `/proc/meminfo` 的 `MemAvailable`：`mem = (MemTotal - MemAvailable) / MemTotal`。
- macOS：`vm_stat` 按行首英文标签取值（`Pages active` / `Pages inactive` / `Pages wired down` / `Pages free`），乘以首行 `page size of N bytes` 换算；不做本地化字符串匹配，匹配不到标签时回退 `os.totalmem/os.freemem`。
- Windows：直接 `os.totalmem/os.freemem`（Node 已封装）。

**磁盘（系统盘）**
- Node v18+：`fs.statfsSync(path)` → `blocks * bsize` 总容量、`blocks - bfree` 已用、`bavail` 可用；`disk = used/total*100`。
- Linux 根路径 `/`；Windows `C:\`；macOS `/`。

**自定义目录（★ 不在主上报路径里做全量遍历）**
- **绝不每 30 秒递归遍历目录**——区块链库动辄几十万到上百万文件，`readdir` + `stat` 会把磁盘 IO 打满，也会拖慢上报。
- **分两种模式，按目录自动判定**：
  1. **独立挂载（mode = mount，优先）**：比较 `fs.statSync(dir).dev` 与父目录的 `dev`，不同即说明该目录是独立挂载点 → 直接用 `fs.statfsSync(dir)` 读分区总量/已用（毫秒级、精确，无需遍历）。
  2. **普通目录（mode = du，低频测量 + 缓存）**：在**独立的后台任务**里执行 `du -sb <dir>`（Linux/macOS；`execFile` + 超时 60 秒 + `maxBuffer` 调大），得到目录内容字节数；结果缓存到内存，**主上报只读缓存**。
- **测量频率**：每 **10 分钟**测一次（代码常量），与 30 秒上报周期完全解耦；同一时间只允许一个测量任务在跑，上一次未结束则跳过本轮。
- **不使用 maxDepth 截断**：截断会让 `dirSizeG` 偏小、20G 阈值失真——宁可低频精确，也不要高频不准。
- **数据新鲜度**：上报携带 `measuredAt` / `measureAgeSec`；缓存超过 **15 分钟**未更新时，该项标记 `stale: true`，服务端**跳过该项阈值判定**（避免用过期数据误报），页面显示「数据更新中」。
- **Windows 无 `du`**：独立挂载用 `statfs`；普通目录用 PowerShell `Get-ChildItem -Recurse | Measure-Object -Property Length -Sum`（同样 10 分钟一次、独立任务）。若目录极大，建议直接把它做成独立挂载（推荐做法）。
- 目录不存在 / 无权限：该项 `exists:false`、`error:"目录不存在"`，仍上报其余指标，不影响主流程。

**上报与容错**
- 采集异常不能让 agent 挂掉：每项指标独立 try/catch，失败则该指标为 `null` 并在 `message` 中说明。
- `cpu` / `mem` / `disk` 任一为 `null` 时，`ok` 仍为 true，但服务端标记该次上报为「指标不完整」，不参与阈值判定（避免误报）。
- 指数退避重试 1/2/4/8 秒，最多 5 次；失败入本地 JSONL 缓冲队列，恢复后补发。
- 定时器 `.unref()`，进程可正常退出；支持 `SIGTERM` 时 flush 缓冲并优雅退出。

### 7.5 服务端判定逻辑
**扫描频率：每 10 秒一次**（代码常量，一个定时器同时扫描 VPS 与服务目标）。

每次扫描对每个 VPS 目标执行：
1. 计算 `silenceSec = now - lastReportAt`。
2. `silenceSec > 120`（**120 秒没心跳即判定离线**，`status = 'down'`，保留 `lastSeenAt`）。
3. 离线持续时间 `offlineSec = now - downSince`（`downSince` 在首次判定离线的扫描时记录）。
4. **离线告警条件**：`status === 'down'` 且 `offlineSec >= 300`（**离线 5 分钟**才告警）。
5. 指标告警条件：读取该 VPS 内存中最近两次采样，对 `cpu`、`mem`、`disk`、以及各 `dir:*` 的 `pct`：
   - 任一指标 **连续两次** 采样值 `>= 90`（`thresholds.usagePct`）→ 触发告警。
   - `dir:*` 若 `stale: true`（测量结果超过 15 分钟未更新）→ **跳过该项判定**，不计入连续次数，也不清零其它指标。
   - 「连续两次」指相邻两次采样；中间若有一次低于阈值则重新计数。
6. 指标缺失（`null`）不参与连续计数。

### 7.6 去重：单台 VPS 24 小时内只告警一次
- 以节点（`nodeType + nodeName`）为维度维护告警抑制：某个 VPS 触发告警后，**24 小时内（`thresholds.alertCooldownSec`）不再发送新的 ntfy 通知**。
- 实现与存放位置见 **§4.5 末节**：冷却基线 = 该节点所有 incident 的 `max(lastNotifiedAt)`，持久化在 `incidents.json` 的逐条记录里，重启不重置。
- 24 小时窗口过后，若异常仍在持续 → 允许再次发送一次（并刷新 `lastNotifiedAt`）。
- 同一台 VPS 的**不同异常项**（如 CPU 超限 + 离线）在 24 小时内也只通知一次；页面上的告警列表仍分条记录。
- 恢复通知也受约束：仅当该 incident 曾真实推送过告警（`notified = true`）时才发，且同一节点 60 分钟内最多一条恢复通知（§9）。被冷却抑制、从未推送过的异常，恢复时静默关闭。

### 7.7 VPS 页面展示
- 表格列：状态（在线/离线/指标告警）、CPU%、内存%、系统磁盘%、自定义目录用量/阈值（仅配置了目录的机器显示该列）、最后心跳、离线时长、告警状态。
- 详情页：当前 CPU/内存/磁盘/各目录数值，最近事件时间线（过去 24 小时告警），当前配置。
- 离线目标置顶并红色高亮。

---

## 8. 服务监控（util.js + sample_service.js）★
### 8.1 两个文件的定位
| 文件 | 用途 | 归属 |
|---|---|---|
| `agents/util.js` | **给其他工程用的监控 util**。单文件、零第三方依赖、只 `require()` Node 内置模块，不依赖本项目任何其他文件。业务工程把它拷进去即可用。 | 随本项目发布，同时可单独分发 |
| `agents/sample_service.js` | **示例服务**，演示如何在业务服务里引用 `util.js` 并上报状态。运行方式：`node sample_service.js`。 | 本项目示例 |

**本节只描述功能与接口约定，不给出实现代码。**

### 8.2 `util.js` 的功能（★ 极简设计）
- **单文件、零依赖**：只允许 `require()` Node 内置模块（`node:fs`、`node:path`）；不 require 本项目任何其他文件，不依赖任何第三方包。拷贝方式：`cp util.js monitor.json <你的工程>/`。
- **CommonJS 规范**：`require()` / `module.exports`。
- **不导出类、不需要构造实例**：导出的是一个现成的函数，调用方 `require` 之后直接用。
  ```js
  const { report } = require('./util.js');
  report('Email Service', 'OK');                       // 正常
  report('Email Service', 'Warning', 'Fail to send to user.');  // 异常 + 说明
  ```
- **配置文件 `monitor.json`**：与 `util.js` 放在同一目录，由 util 自己在首次使用时读取（读取失败则 report 静默失效，不抛异常）。
  ```json
  {
    "serverUrl": "http://127.0.0.1:8787",
    "service_key": "ak_live_yyyyyyyy"
  }
  ```
  | 字段 | 说明 |
  |---|---|
  | `serverUrl` | 监控服务端地址 |
  | `service_key` | **API Key**，与服务端 `config.json` 的 `service_key` 一致；由使用者直接配置并写入本文件 |
- **只有 `report` 一个方法**：
  - `report(name, status, desc)`：向监控服务端上报一条状态记录。
    - `name`：服务/任务名（如 `"Email Service"`）——**同时作为节点标识**，服务端按它归组并展示在告警文案里。
    - `status`：状态字符串（如 `"OK"` / `"Warning"`），与成功白名单比较。
    - `desc`：**可选**，补充说明（如 `"Fail to send to user."`），原样带进告警正文，便于定位原因。
    - 调用形式：`report("Email Service", "OK")` / `report("Email Service", "Warning", "Fail to send to user.")`。
  - 异步发起一次 HTTP POST，携带 `Authorization: Bearer <service_key>`。
  - **绝不向业务抛异常**：内部捕获所有错误（含配置缺失、连接失败、超时、非 2xx）。
  - **上报失败直接忽略**：不重试、不缓存、不落盘。
  - 返回永不 reject 的 Promise，调用方可完全忽略返回值。
- **心跳由调用方决定**：util 不带定时器。业务侧按自己的节奏周期性调用 `report(...)`；服务端只要 120 秒内收到过该 name 的任何上报，就认为它在线。
- **不读取本工程的 `config.json` / `ntfy.json`**——它只认自己旁边的 `monitor.json`，因此可以整对拷进任何工程。
- **配置文件只放使用者关心的两样**：`serverUrl`、`service_key`；服务名称由 `report()` 的第一个参数直接给出，不进配置文件。超时、重试等实现细节是代码常量（单次请求超时 8 秒），也不出现在配置里。

### 8.3 上报协议（服务端共用）
```
POST {serverUrl}/api/v1/report
Authorization: Bearer <service_key>
Content-Type: application/json
```
```json
{ "name": "Email Service", "status": "Warning", "desc": "Fail to send to user.", "ts": 1764643200000 }
```
- `name`：服务/任务名（如 `Email Service`），既是节点标识也是告警文案里的名称（与 VPS 上报同名字段）。
- `status`：状态字符串，与成功白名单比较。
- `desc`：可选说明文本，原样透传给告警文案（无 desc 时该字段可省略）。
- `ts`：上报时间。
- 响应：成功 `200`；Key 无效 `401`（内容不入库、不更新心跳）。

### 8.4 `sample_service.js` 的功能
- `require('./util.js')` 拿到 `report` 函数（**无需构造实例**）。
- 用 `setInterval` 周期性调用 `report("Email Service", "OK")` 上报状态；另演示一次 `report("Email Service", "Warning", "Fail to send to user.")` 以验证服务端能识别非法状态并把说明带进告警。
- 演示「报告失败不影响业务」：即便服务端不可达，业务主循环照常执行，util 内部已吞掉异常。
- 演示进程退出时清理定时器（`SIGTERM` / `SIGINT` 时 `clearInterval`）。
- 所有 `report` 调用均可裸调用，无需 `await`、无需 `try/catch`。

### 8.5 服务端状态判定规则
- 服务端收到 `status` 后，与**成功状态白名单**比较：
  - 白名单（默认 `thresholds.successStatuses`）：`OK`、`Success`、`Done`（大小写不敏感，前后空格忽略）。
  - **只要 `status` 不在白名单中 → 判定为异常**，立即触发告警。
- 告警文案（中文）：
  - 标题 `🔴 服务状态异常 · Email Service`
  - 正文（有 desc 时）：`服务「Email Service」上报的状态为「Warning」，不在允许的状态列表（OK / Success / Done）内，判定为服务异常。说明：Fail to send to user. 请检查服务状态。`
  - 正文（无 desc 时）：`服务「Email Service」上报的状态为「Warning」，不在允许的状态列表（OK / Success / Done）内，判定为服务异常，请检查服务状态。`
  - `desc` 为空时该行整段省略。
- 判定与告警同样受 **24 小时只告警一次**的冷却限制。
- 白名单可通过 `config.json` 的 `thresholds.successStatuses` 调整（例如新增 `Degraded`、`Running`）。

### 8.6 24 小时只告警一次
- 以节点（`nodeType + nodeName`）为维度，与 VPS 共用同一套冷却机制（`thresholds.alertCooldownSec` = 86400，存放方式见 §4.5）：
  - 触发告警后推送一次 ntfy，**24 小时内不再推送**（无论异常是状态非法、心跳丢失还是任务失败）；
  - 冷却期内仍更新 incident 与页面状态；
  - 冷却期满且异常仍在持续 → 允许再推送一次；
  - 恢复通知遵守「配对 + 节流」：只有真正推送过告警的 incident 才可能发恢复；同一节点 60 分钟内最多一条恢复通知（§9）。

### 8.7 离线判定（与 VPS 同机制）
- 服务端**每 10 秒**扫描一次（与 VPS 共用同一个扫描定时器）。
- **120 秒没心跳**判定为离线（`status = 'down'`）。
- **离线满 5 分钟**才告警：
  - 标题 `🔴 服务心跳丢失 · email-monitor`
  - 正文 `后台服务「email-monitor」已 5 分钟未上报心跳，判定为失联，请检查服务进程是否存活。`
- 服务恢复上报后自动关闭 incident；若该 incident 曾真正推送过告警且不在恢复节流窗口内，才发送 `🟢 已恢复 · email-monitor`（规则同 §9）。

### 8.8 服务接入方式
- **接入三步**：
  1. 在监控服务端 `config.json` 中配置好 `service_key`（自己写，形如 `ak_xxx`）。
  2. 把 `util.js` 与 `monitor.json` 拷进业务服务目录，在 `monitor.json` 中填 `serverUrl`、`service_key`（与服务端一致）。
  3. 业务服务 `const { report } = require('./util.js');` 后周期调用 `report("服务名", "OK")`。
- **不需要预先创建目标**：首次携带合法 Key 的上报会自动建档并出现在面板上。
- UI「服务」页提供接入代码一键复制：`require` util + `monitor.json` 片段 + 定时调用 `util.report(...)` 的示例。

---

### 8.9 API Key 校验（VPS 与 service 共用，★）
**两把 Key，由使用者直接配置并写入文件；服务端启动时读取一次。**

- **服务端侧**（`config.json`）：
  ```json
  "server": {
    "vps_key": "ak_live_xxxxxxxx",
    "service_key": "ak_live_yyyyyyyy"
  }
  ```
  - 两把 Key 相互独立：一把只给 VPS 节点（linux.js / windows.js / mac.js），一把只给业务服务（util.js）。
  - **用哪把 Key 上报，就决定目标类型**：匹配 `vps_key` → 归为 VPS 目标；匹配 `service_key` → 归为服务目标。请求里无需声明类型。
  - 轮换或吊销：改配置文件后重启服务端生效。
  - 密钥文件 `config.json` 建议加入 `.gitignore`，Linux 下 `chmod 600`。
- **客户端侧**：
  - VPS：本机 `config.json` 的 `vps_key` 字段。
  - service：业务服务目录 `monitor.json` 的 `service_key` 字段，值与服务端 `service_key` 一致。
  - 两端填的是**同一个值**，由使用者手工复制到各个文件；服务端不生成、不签发、不回收密钥。
- **服务端校验流程**（上报处理逻辑）：
  1. 取 `Authorization: Bearer <key>`；缺失或格式不对 → `401`。
  2. 比对 `vps_key` 与 `service_key`：
     - 匹配 `vps_key` → 目标类型为 vps；
     - 匹配 `service_key` → 目标类型为 service；
     - 都不匹配 → `401`（不区分「不存在」与「不匹配」，避免探测）。
  3. 校验通过后：按上报里的 `name` 查找内存中的节点；**不存在则自动建档**（内存态，类型由所用 Key 决定）。
  4. 正常入库、更新 `lastReportAt`、跑规则、触发告警。
  5. `401` 的上报**不入库、不更新心跳**，因此该目标会被继续判为离线——这是预期行为。
- **与不持久化策略的关系**（§4.3）：VPS / service 目标只存在于内存，服务端重启后清空；由于 **Key 写在服务端的配置文件里、不会因重启丢失**，节点重启后第一次上报即可自动重建目标，无需人工干预。
- **无 UI 入口**：Key 完全通过配置文件管理，页面上不展示、不提供编辑。

## 9. 内置规则与告警判定
**规则全部内置在代码中，不需要 `rules.json`、也不提供规则编辑界面**——阈值来自 `config.json` 的 `thresholds`，判定逻辑固定。

| 类型 | 条件 | 级别 |
|---|---|---|
| vps | `cpu >= 90` **连续 2 次** | warning |
| vps | `mem >= 90` **连续 2 次** | warning |
| vps | `disk >= 90` **连续 2 次** | warning |
| vps | `dir:*` 目录大小达到配置阈值的 90%（如 20G 配置 → 18G 触发）**连续 2 次** | warning |
| vps | 离线（>120 秒无心跳）**持续 5 分钟** | critical |
| site | 连续 3 次访问失败（巡检轮次间隔 3 分钟） | critical |
| site | SSL 证书剩余天数 `< 30` | warning |
| site | SSL 证书已过期（`daysToExpire <= 0`） | critical |
| service | 上报 `status` 不在白名单（OK / Success / Done） | critical |
| service | 心跳丢失（>120 秒无上报）**持续 5 分钟** | critical |

**判定要点**
- 「连续 N 次」的计数保存在内存（按目标 + 指标维度），中间一次不满足即清零。
- 异常一旦成立 → 创建 incident（带 `nodeType` / `nodeName` / `ruleKey`，记录在 `incidents.json`）→ 按节点 24 小时冷却决定是否推送 ntfy（§4.5）。
- **推送与恢复必须配对**：incident 记录 `notified`（本次异常是否真的发出过告警）。只有 `notified = true` 的 incident 在恢复时才可能发恢复通知；被冷却抑制掉、从未推送过的 incident，恢复时**静默 resolve**，不发任何消息。
- **恢复通知也要节流**：即使 `notified = true`，同一节点 **60 分钟内最多发送一次恢复通知**（`recoveryCooldownSec`，代码常量）。节流内恢复的记录只更新页面状态，`resolvedNotifiedAt` 不更新。
- 通知发送失败只记日志，不影响判定与 incident 状态。

## 10. ntfy 通知实现 ★ 自建实例 + 中文文案
### 10.1 实现
- 基址与 topic 来自 **`ntfy.json`**（独立的通知配置加载）：`baseUrl` 指向**自建实例**（如 `https://ntfy.example.com`），`topic` 为告警主题，`token` 为自建实例的 access token（`tk_` 开头）。
- 发送：`POST ${baseUrl}/${topic}`，`Content-Type: text/plain; charset=utf-8`。
- 头部：
  - `Title: <标题>`（UTF-8 直接放标题头，ntfy 支持）
  - `Priority: 1|2|3|4|5`（默认 3；critical→4，warning→3，info→2）
  - `Tags: <tag1,tag2,...>`（**逗号分隔**，不是 `|`；如 `warning,skull`、`white_check_mark`）
  - `Authorization: Bearer <ntfy.token>`（**自建实例必填**，否则返回 401/403）
- Body 为纯文本消息正文（UTF-8）。
- **所有时间统一按北京时间（UTC+8）显示**，与服务器系统时区无关（内部按 UTC+8 格式化输出）。
- 超时 10s；失败仅 `console.error` 记录，不重试超过 2 次。

### 10.2 消息模板（★ 全中文，场景化）
**不提供通用 `formatAlert(incident, node, rule)` 模板**——各场景字段不同（网站没有 `rule.operator`，服务没有 `rule.threshold`），统一模板会出现字段缺失与文案不一致。改为**按场景各写一个构建函数**，统一返回 `{ title, body, priority, tags }`。

**统一约定**
- 所有文案中文；时间一律北京时间（UTC+8）。
- 所有消息发到 `ntfy.json` 的同一个 `topic`（默认 `vps_alerts`），靠标题前缀与图标区分级别。
- 推送字段只有：`Title`、`Priority`、`Tags`、`Authorization`，正文为纯文本。

**场景与构建器**

| 场景 | 构建器 | 标题 | 关键字段 |
|---|---|---|---|
| VPS 指标超限 | `vpsMetricMessage(incident, node)` | `🟠 VPS {指标}过高 · {node.name}` | 指标中英文名、当前值、阈值、连续命中次数 |
| VPS 离线 | `vpsOfflineMessage(incident, node)` | `🔴 VPS 离线 · {node.name}` | 最后心跳时间、离线时长 |
| 网站连接失败 | `siteDownMessage(incident, site)` | `🔴 网站连接失败 · {site.name}` | URL、连续失败次数、失败原因、最近状态码、最近延迟 |
| SSL 即将过期 | `sslExpiringMessage(incident, host)` | `🟠 SSL 证书即将过期 · {host}` | 剩余天数、到期时间、签发者、CN |
| SSL 已过期 | `sslExpiredMessage(incident, host)` | `🔴 SSL 证书已过期 · {host}` | 过期时间、已过期天数 |
| SSL 检查失败 | `sslErrorMessage(incident, host)` | `🟠 SSL 证书检查失败 · {host}` | 最近错误 |
| 服务状态异常 | `serviceStatusMessage(incident, node)` | `🔴 服务状态异常 · {node.name}` | 上报状态、白名单、`desc` 说明 |
| 服务离线 | `serviceOfflineMessage(incident, node)` | `🔴 服务心跳丢失 · {node.name}` | 最后上报时间、离线时长（5 分钟） |
| 恢复 | `recoveryMessage(incident, node)` | `🟢 已恢复 · {node.name}` | 异常类型、持续时长 |

**文案示例（以此为准）**

- VPS 指标超限
  - 标题 `🟠 VPS CPU 使用率过高 · vps-hk-01`
  - 正文 `VPS 服务器「vps-hk-01」的 CPU 使用率已连续 2 次达到 90% 以上，当前值 92%。`
- VPS 离线
  - 标题 `🔴 VPS 离线 · vps-hk-01`
  - 正文 `VPS 服务器「vps-hk-01」已离线超过 5 分钟，最后一次心跳时间 2026-12-03 09:12:30，请检查网络与主机状态。`
- 网站连接失败（连续 3 次，间隔 3 分钟）
  - 标题 `🔴 网站连接失败 · Foxtrex Bridge API`
  - 正文 `网站「Foxtrex Bridge API」（https://api.foxtrex.com/bridge?address=abc）已连续 3 次访问失败，最近一次失败原因：HTTP 500，最近状态码：500，最近延迟：—，请检查服务状态。`
- SSL 证书即将过期（剩余 ≤ 30 天）
  - 标题 `🟠 SSL 证书即将过期 · foxtrex.com`
  - 正文 `主机 foxtrex.com 的 SSL 证书将在 19 天后过期（到期时间 2026-12-21），剩余时间已不足 30 天，请及时续签。签发者：Let's Encrypt，CN：foxtrex.com。`
- SSL 证书已过期
  - 标题 `🔴 SSL 证书已过期 · foxtrex.com`
  - 正文 `主机 foxtrex.com 的 SSL 证书已于 2026-11-30 过期（已过期 3 天），站点可能无法正常访问，请立即续签。`
- SSL 检查失败
  - 标题 `🟠 SSL 证书检查失败 · api.foxtrex.com`
  - 正文 `主机 api.foxtrex.com 的 SSL/TLS 握手失败，无法获取证书信息。最近错误：xxx。`
- 服务状态异常（status 不在白名单）
  - 标题 `🔴 服务状态异常 · Email Service`
  - 正文 `服务「Email Service」上报的状态为「Warning」，不在允许的状态列表（OK / Success / Done）内，判定为服务异常。说明：Fail to send to user. 请检查服务状态。`
  - 无 `desc` 时省略「说明」一段。
- 服务心跳丢失（离线满 5 分钟）
  - 标题 `🔴 服务心跳丢失 · email-monitor`
  - 正文 `后台服务「email-monitor」已 5 分钟未上报心跳，判定为失联，请检查服务进程是否存活。`
- 恢复
  - 标题 `🟢 已恢复 · {node.name}`
  - 正文 `「{node.name}」已恢复正常，异常类型：{场景}，持续时长约 X 分钟，告警已自动关闭。`
  - 发送前提：incident `notified = true`，且该节点距上一条恢复通知超过 60 分钟（见 §9）。

**优先级与标签**
| 场景 | Priority | Tags（逗号分隔） |
|---|---|---|
| critical 告警 | 4 | `rotating_light,warning` |
| warning 告警 | 3 | `warning` |
| 恢复 | 2 | `white_check_mark` |
| 启动成功 | 2 | `white_check_mark` |

### 10.3 服务启动成功通知
- 服务端**启动成功后立即**通过 ntfy 发送一条通知，确认监控服务已正常拉起。
- 内容（中文）：
  - 标题 `🟢 监控服务启动成功`
  - 正文 `监控服务端已于 2026-12-02 16:30:00 启动成功。版本：1.0.0；运行环境：Node.js 26；已加载网站 N 个；VPS 与服务目标为运行时内存态，等待各节点上报。`
  - Priority 2，Tag `white_check_mark`。
- 发送时机：`server.js` 启动流程的最后一步——HTTP 服务监听成功、调度器启动、配置加载完成之后执行。
- 若 ntfy 发送失败（实例不可达等），**不影响服务启动**，仅在服务端日志记录错误；下次启动会再次尝试。
- 启动通知**不受 24 小时告警冷却限制**（它不是告警），每次启动发送一次。
- 附带说明：因 VPS / 服务目标不持久化，重启后页面会短暂显示空列表，属于预期行为。

---

## 11. HTTP API
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | /api/v1/report | 上报（VPS/服务共用） |
| POST | /api/v1/nodes | 可选：预置节点（首次合法上报会自动建档，通常无需调用） |
| GET/DELETE | /api/v1/nodes[/:name] | 节点（VPS / 服务）列表与详情 |
| GET | /api/v1/nodes/:name/agent-config | 获取该 VPS 的端侧 config.json 模板（vps_key 留空，由使用者自行填入） |
| GET | /api/v1/sites | ★ 网站列表（清单 + 内存运行状态） |
| POST | /api/v1/sites | ★ 添加网站（name + url） |
| GET | /api/v1/sites/:id | 详情 + 最近一次探测结果 |
| DELETE | /api/v1/sites/:id | ★ 删除网站 |
| POST | /api/v1/sites/check-now | 立即执行一轮全部网站检查；若正在巡检则排队合并，返回 `{ started: false, queued: true }` |
| GET | /api/v1/ssl | ★ SSL 证书到期列表 |
| GET | /api/v1/incidents?status=open | 告警列表（含 `nodeType` / `nodeName` / `desc`；保留策略见 §4.4） |
| POST | /api/v1/incidents/:id/ack | 确认 |
| GET | /api/v1/overview | 首页汇总 |
| GET | /api/v1/config | 查看当前生效配置（config.json，敏感字段掩码，只读） |

鉴权：**上报接口**用 `Authorization: Bearer <key>`，校验 `config.json` 的 `vps_key` / `service_key`；**管理写接口**用 `config.server.adminToken`；读接口先不鉴权，部署时用反向代理限制。

---

## 12. 前端页面（原生，无 build）
1. **总览**：三类目标状态卡片、当前告警数、过去 24 小时告警条数。
2. **VPS**：状态、CPU/内存/磁盘进度条、最后上报时间、详情数值。
3. **网站（★）**：表格列 = 名称、URL、状态徽章、HTTP 状态码、延迟、连续失败次数、最近检查时间、**SSL 剩余天数**、操作（删除）。顶部「+ 添加网站」按钮（只填名称与 URL）与「立即检查全部」按钮。
4. **SSL 证书（★）**：主机、签发者、CN、到期时间、剩余天数、状态（正常/即将到期/已过期）、所属站点、操作（立即检查）。
5. **服务**：最近上报状态与时间、当前 `status` 值、最近一次上报的 `desc` 说明、最近一次异常状态、接入代码一键复制（`require` util + `monitor.json` + `util.report`）。
6. **告警**：incident 时间线（含 desc 说明）、确认/静默、24 小时冷却状态。
7. **配置（只读展示）**：页面只展示当前生效的配置（阈值、扫描参数、API Key 数量、ntfy 主题），**不提供编辑**——所有配置手工维护 `config.json` / `ntfy.json`，改完重启服务端生效。

- 前端路由 `history.pushState`，数据 `fetch`，事件委托，模板字符串 + `escapeHtml()` 防 XSS。
- 可见时每 5s 轮询总览/告警，页面隐藏时暂停。

---

## 13. 实施顺序
1. **A 骨架**：package.json + config.json + ntfy.json + server.js + router/http/storage/config + 静态页 + 启动成功通知 → `node server.js` 跑通。
2. **B 网站模块**：sites.json 增删（name + url）+ 单个链式巡检任务（轮次间隔 3 分钟）依次探测 + 网站页 + 立即检查全部。
3. **C SSL 证书**：在网站扫描同一轮内做 TLS 握手 + ssl.json + 到期倒计时 + 告警 + SSL 页。
4. **D ntfy 通知**：通知发送 + 内置规则判定 + incidents + 告警页。
5. **E 上报链路**：上报接口 + linux/windows/mac 三套 agent + 10 秒扫描 + 120 秒离线判定 + 连续两次 90% 阈值判定 + 24 小时告警抑制。
6. **F 服务 util**：util.js（单文件零依赖）+ sample_service.js + 服务页 + 接入代码生成。
7. **G 仪表盘**：总览统计、24 小时告警时间线、配置只读页。

每一步都能独立运行验证。

---

## 14. 已确认事项与部署清单
### 14.1 部署时由使用者填写（不预置真实值）
1. `ntfy.json`：自建实例 `baseUrl`、`topic`（默认 `vps_alerts`）、`token`；并确认该 topic 已在 ntfy 后台创建且授权给该 token。
2. `config.json`：`server.host/port`、`adminToken`、`vps_key`、`service_key`。
3. 面板监听地址：默认 `127.0.0.1`；需要外网访问时自行改为 `0.0.0.0` 并在反向代理层做访问控制（读接口本身不鉴权）。
4. 各 VPS 节点：把 `config.json`（含 `name` / `vps_key` / `intervalSec` / 可选 `diskDirs`）拷到对应机器。
5. 各业务服务：把 `util.js` + `monitor.json`（含 `serverUrl` / `service_key`）拷进工程，调用 `report('服务名', '状态', '说明')`。
6. 网站清单：部署后在前端「+ 添加网站」逐条添加。

### 14.2 已拍板的实现口径
- **ntfy 通知**：只发标题 + 中文正文，不带 `Click` / `Actions` 等附加能力。
- **时间显示**：统一按北京时间（UTC+8）输出，与服务器系统时区无关。
- **网站检查调度**：**本轮全部检查结束后再等 3 分钟开始下一轮**（链式调度）；实际间隔 = 本轮耗时 + 3 分钟，站点变多或某站变慢都不会堆积任务。
- 网站成功判定、成功状态白名单、告警级别、证书阈值、24 小时冷却范围、服务名即节点标识——均按文档当前默认值实现，不额外提供可配置项。
- 历史数据：只保留「24 小时内最多 100 条 + 最近 10 条带 desc 的告警」。

