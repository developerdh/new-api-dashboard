# 架构与存储设计

本文是 new-api-dashcam 的设计基线。部署与运维见 [03-deployment.md](03-deployment.md)，取舍理由见 [04-decisions.md](04-decisions.md)。

## 1. 总体架构

```text
client
  │
  ▼
nginx :443 ──── location /v1/ ────┬──► new-api-dashcam :3090 ──► new-api :3000
                                  │         │
                                  │         └── 写 data/dashcam/blobs、data/dashcam/index
                                  │
                                  └──►（backup，代理不可用时直连）

dashboard :3088 ── 读 data/dashcam（:ro 挂载）── 渲染会话
```

三个进程职责严格分离：

| 进程 | 职责 | 不做 |
|---|---|---|
| new-api-dashcam | 透传、按白名单落盘、写索引；best-effort 提取元数据（模型名 / 会话键哈希）与 token 用量 | 不做协议归一化、不解析消息块、不连数据库 |
| new-api | 鉴权、计费、路由 | 不感知采集存在 |
| dashboard | 读文件、归一化、展示 | 不写入采集目录（挂载为只读） |

## 2. 采集点为何必须在转发路径上

| 方案 | 能取请求 | 能取响应 | 原因 |
|---|---|---|---|
| `nginx mirror` 旁路 | 是 | **否** | mirror 复制请求；响应只有主请求那一份 |
| 前置代理 | 是 | 是 | 处于转发路径中，双向 body 都经过 |
| eBPF / 抓包 | 是 | 是 | 内核层复制，但无请求关联、运维复杂 |

“要返回内容”与“不进入关键路径”不可同时满足。本设计选择进入路径，并用 nginx failover 把可用性影响压到“只丢采集”。

## 3. 故障域与降级

代理是新增的可用性变量，因此必须显式定义失效行为。

| 场景 | 代理行为 | nginx 行为 | 业务影响 |
|---|---|---|---|
| 进程未启动 / 端口未监听 | — | `max_fails` 命中后切 `backup` 直连 | 无 |
| 记录目录不可写 | 启动成功，仅转发 | 正常转发 | 无 |
| 磁盘写失败 | 记录 `capture_write_failed`，继续转发 | 正常转发 | 无 |
| 上游不可达 | 返回 502 JSON | 按 `proxy_next_upstream` 重试 | 与直连一致 |
| 转发中途进程崩溃 | 请求中断 | 已发送部分响应，无法重试 | 该请求失败（唯一残余风险） |

支撑上述行为的三条实现约束，不可放松：

1. 转发 goroutine 只做内存缓冲（memcpy）与非阻塞入队；落盘/压缩/索引/正则由后台 worker 独占（D-P3），磁盘慢只造成采集延迟。
2. 采集队列有界（`DASHCAM_QUEUE_CAP`，默认 256），满则丢弃并计数，绝不反压转发。
3. 任何采集异常只写日志，不改变响应状态码与内容。

资源围栏（D-P3）：全局字节预算 `DASHCAM_MEM_BUDGET`（默认 256 MB，`0` = 停采总开关）约束在途缓冲总量；三层降级依次为——预算超限拒收新请求（`skipped++`）、在途记录停止缓冲（释放正文内存、索引行置 `tr` 位、`dropped++`）、队满丢弃整条（`dropped++`）。每一步只丢采集，转发零感知。`/healthz` 输出 `dropped` 与 `buffered_bytes` 供发现"正在降级"。

## 4. 存储布局

```text
$DASHCAM_DIR/
├─ meta.json                      # 代理启动时写入的抽样状态（D-P2，见 §4.4）
├─ blobs/
│  └─ 2026-11-13/                 # 按天分目录：便于整目录清理与按日期定位
│     └─ 6981744f7254/            # 调用方指纹：sha256(Authorization) 前 12 位
│        ├─ seg-09-00.pack        # 段式打包（D-P5）：多条记录顺序追加，见 §4.5
│        ├─ <trace>.req[.gz]      # 旧布局（D-P5 之前的二进制所写），双路径读
│        └─ <trace>.res[.gz]
└─ index/
   └─ 2026-11-13.ndjson           # 当天索引，追加写
```

### 4.1 命名规则

| 元素 | 规则 | 说明 |
|---|---|---|
| 日期目录 | 服务端本地时区 `YYYY-MM-DD` | 与运维习惯一致；跨时区部署需固定 `TZ` |
| 调用方目录 | `sha256(凭据归一值)[:12]`，无凭据时为 `_anon`；归一规则见 §4.6 | 不可逆，不泄露密钥 |
| 文件名（旧布局） | `<trace>` | 优先取 `X-Trace-Id`，其次 `X-Request-Id`，均无则生成 32 位 hex |
| trace 校验 | `^[A-Za-z0-9._-]{8,71}$` | 同时防路径穿越 |
| 段文件名（D-P5） | `seg-<HH>-<seq>.pack` | HH 为记录所属小时，seq 当天接续递增；达 32 MB 或跨小时滚动 |
| 同日同名 trace | 索引出现两行同 `t` | 旧布局换名逻辑已随段化移除；详情接口按既有 `ambiguous_trace`(409) 处理 |
| 扩展名（旧布局） | `.req` / `.res`，压缩后追加 `.gz` | **不要按后缀猜测**，以索引 `qz` / `rz` 为准 |

### 4.2 不使用 user_id 的原因

New API 不透传用户身份，请求中只有 `sk-...` 形式的密钥，代理无法获知 `user_id`。可选做法有三种，均已否决：

| 方案 | 否决理由 |
|---|---|
| 代理连数据库反查 | 破坏"零外部依赖"，数据库故障会牵连转发 |
| 代理定时拉取 New API 管理接口 | 引入凭据与额外接口依赖，失败路径复杂 |
| 请求头注入用户信息 | 需要在 New API 侧改造，违反"不改 New API" |

因此用调用方指纹代替。指纹与 token 一一对应，而 token 属于某个用户；看板读取时用指纹反查 `tokens.key` 得到 `user_id`，聚合维度不受影响。

拼接规则（看板实现细节，实测确认）：代理哈希的是**凭据归一后的完整值**（`strings.TrimSpace` 后），而 `tokens.key` 是 **48 字符、不含 `sk-`** 的密钥本体。因此看板必须拼回前缀再哈希：

```text
fp = sha256(prefix + tokens.key)[:12]
```

`prefix` 集合由 `DASHCAM_TOKEN_HEADER_PREFIX` 配置（默认 `Bearer sk-,sk-`，逗号分隔）。采集侧按 New API `TokenAuth()` 的归一语义识别凭据形态（详见 §4.6），`Authorization` 与 `x-api-key` 等形态归一为 `Bearer <key>`，裸 `sk-` 形态由别名兜底。实测：`tokens.id=1 / user_id=1` → `dbbbf1891a47`，与索引 `u`、目录名完全一致。前缀与调用方形态不一致时表现为**查不到会话**（漏配），不会错配到其他用户。

### 4.6 凭据形态归一（归属链路）

采集侧 `credentialOf(r)` 复现 New API `middleware/auth.go` 的 `TokenAuth()` 覆盖顺序（2026-12-12 源码核对），仅用于指纹计算，不改写转发请求头：

| 顺序 | 条件 | 动作 |
|---|---|---|
| 1 | `Sec-WebSocket-Protocol` 含 `openai-insecure-api-key.<key>` | `cred = "Bearer " + key` |
| 2 | 路径含 `/v1/messages` 或 `/v1/models`，`x-api-key` 非空 | 覆盖 cred（归一为 `Bearer <key>`） |
| 3 | Gemini models 路径，query `key` 非空 | 覆盖 cred |
| 4 | 同上，`x-goog-api-key` 非空 | 再覆盖 cred |
| 5 | cred 为空或 `midjourney-proxy`，`mj-api-secret` 非空 | 兜底 `Bearer <key>` |
| 6 | 全空 | `_anon` |

多凭据并存时按此覆盖顺序，不简化为"Authorization 优先"——否则 `/v1/messages` 同时带两种凭据会错配用户。出处与裁决见 `09-known-defects.md` 归属章。

### 4.3 原子性

写入流程（flush worker 执行，D-P5 段式打包）：缓冲 → 追加进当日段文件（定长头 + payload）→ 追加索引。
不再有 tmp 文件与 rename——**索引行只在整条记录写完后追加**，读取方永远看不到半条；
写失败留下的段尾残条没有索引行，不可见，长度头保证可跳过（见 §4.5）。

请求侧只有内存缓冲与非阻塞入队：预算超限拒收新请求、在途停缓冲（tr 位 + dropped）、队满丢弃——三层降级见 §3。

### 4.5 段式打包（D-P5）

布局 `blobs/<date>/<fp>/seg-<HH>-<seq>.pack`，多条记录顺序追加，文件数从 2N/天降到每天几十个段。记录格式（定长二进制头 + payload）：

```text
[magic 4B "DCPK"][reqLen 4B LE][resLen 4B LE][flags 2B LE][req payload][res payload]
flags: bit0=req gzip(qz)  bit1=res gzip(rz)  bit2=req 截断  bit3=res 截断
```

- reqLen/resLen 是 payload 落盘字节数（gzip 后）；整条 = 14 + reqLen + resLen，段尾崩溃半条靠长度头跳过；
- req/res 各自独立判定 gzip（阈值沿用 `GZIP_THRESHOLD`，`qz`/`rz` 语义与逐文件一致），段文件本身不压缩；
- 段达 32 MB 或跨小时滚动；进程重启后从新段开始（不向崩溃残留的段尾追加），seq 从目录现有段接续；
- 索引增加 `seg` / `off` / `ln`（off 指向记录头起点，ln = 整条字节数）；**无 `seg` 的旧行走旧的两文件路径，新旧并存**，不做任何数据迁移；
- 读侧：1 次 open + 按需 pread（比旧布局 2 次 open 更少），按 flags 决定解压；
- 清理不受影响：段文件位于日期目录内部，`clean-dashcam.sh` 整目录删除天然覆盖。

### 4.4 抽样状态（meta.json，D-P2）

代理启动时把抽样配置覆盖写入 `$DASHCAM_DIR/meta.json`，看板只读读取后展示统一口径提示（避免看板/代理两处配置漂移）：

```json
{ "sampling_enabled": false, "sample_modulus": 0, "sample_keep": 1 }
```

文件缺失 = 视为未开启（兼容未升级的旧代理）；解析失败同样按未开启处理，只影响提示、不影响列表。抽样判定本身在代理侧 `shouldCapture` 之前完成：`sha256(指纹) % N < K` 采集，未命中只进 `skipped` 计数（设计与限制见 [06-performance-plan.md](06-performance-plan.md) §12）。

## 5. 索引格式

每天一个 NDJSON，每行一条请求记录，单次 `write` 追加（`O_APPEND` 下小于 `PIPE_BUF` 的写是原子的，多协程并发安全）。字段名刻意缩短以控制体积。

| 字段 | 类型 | 含义 |
|---|---|---|
| `t` | string | trace id，等于文件名 |
| `u` | string | 调用方指纹（凭据归一值 `sha256[:12]`），等于二级目录名；无凭据为 `_anon` |
| `d` | string | 开始时间，RFC3339Nano |
| `p` | string | 请求路径 |
| `m` | string | 模型名，仅从请求体前 8 KB 提取，非完整解析 |
| `s` | int | HTTP 状态码 |
| `st` | bool | 是否流式请求 |
| `ms` | int | 总耗时（毫秒） |
| `ft` | int | 首字节耗时（毫秒）；无输出为 0 |
| `rq` / `rs` | int | 请求 / 响应落盘字节数（截断后的实际值） |
| `qz` / `rz` | bool | 对应文件是否 gzip |
| `tr` | int | 截断位掩码：`1`=请求截断，`2`=响应截断，`4`=客户端中断（D6：响应流拷贝中途断开且响应不完整，记录为部分响应），`8`=客户端收尾断开（断开时响应已含流结束标记 [DONE]/message_stop/response.completed，记录完整） |
| `e` | string | 上游错误信息，成功时省略 |
| `ip` | string | 客户端 IP |
| `k` | string | 会话键哈希（sha256(key) 前 16 位十六进制），无会话标识时省略 |
| `h` | string | 客户端 harness 名（识别结果，仅标签不参与聚合）：采集端固定词表 `dsh / codex / claude-code / opencode / codex-desktop / workbuddy / zcode`，随演进可加词；读取侧宽松校验 `[a-z0-9-]{1,32}`，未识别客户端省略 |
| `pt` / `ct` | int | token 用量：输入 / 输出。采集时从响应正文 best-effort 提取（尾部窗口扫描 usage 对象，`dashcam/usage.go`），失败或旧版采集省略 |
| `cc` / `cw` | int | token 用量：缓存命中输入 / 缓存写入。零值省略 |
| `seg` | string | 段式打包（D-P5）：记录所在段文件名 `seg-<HH>-<seq>.pack`。**缺失 = 旧的两文件布局**（`<trace>.req[.gz]` / `.res[.gz]`），读取方按此选路径 |
| `off` | int | 段内记录起始偏移（指向 14B 二进制头）。段内首条为 0，被 omitempty 略去，读取方缺省视为 0 |
| `ln` | int | 段内整条记录字节数（14B 头 + req/res payload，gzip 后）；与头部声明的长度不一致 = 段损坏，按记录缺失处理 |

示例：

```json
{"t":"0123456789abcdef0123456789abcdef","u":"6981744f7254","d":"2026-11-13T09:36:25.0621778+08:00","p":"/v1/chat/completions","m":"gpt-4o-mini","s":200,"st":true,"ms":51,"ft":14,"rq":87,"rs":117,"qz":false,"rz":false,"tr":0,"ip":"127.0.0.1","pt":1200,"ct":48,"cc":900}
```

> **usage 提取契约**：采集端（Go，`dashcam/usage.go`）与看板（TS，`src/server/dashcam/normalize.ts`）对同一段正文必须给出相同数字；契约样例在 `dashcam/testdata/usage/`，两侧测试共用（任一侧行为变更测试即红）。看板以索引字段为唯一权威来源，正文解析仅作旧数据回退。

### 5.1 为什么索引里没有提示词

索引只存元数据，正文在 blob 文件。这样列表页可以只读一个文件完成分页，无需打开每个 blob；代价是列表无法直接做全文检索，检索需遍历 blob（见 §7.3）。

### 5.2 会话键提取（harness 识别）

`k` 的来源由「仅请求体」扩展为「识别客户端 → 按策略提取」：dashcam 内置四家 harness（dsh / Codex CLI / Claude Code / opencode）的识别规则与有序会话键候选（请求头 + 请求体白名单头），未识别客户端保持原有 body 提取（`prompt_cache_key` / `metadata.session_id`，按路径门控）不变；识别结果落在索引 `h` 字段。完整识别信号表、候选序、排除头清单与源码级证据见 [08-session-aggregation-design.md](08-session-aggregation-design.md) §3/§5。

## 6. 截断、压缩与容量

### 6.1 上限

| 配置 | 默认 | 语义 |
|---|---|---|
| `MAX_REQUEST_BYTES` | 128 MiB | 落盘上限，超出截断并置 `tr` 位；**转发不截断** |
| `MAX_RESPONSE_BYTES` | 128 MiB | 同上 |
| `GZIP_THRESHOLD` | 64 KiB | 超过则压缩，`0` 关闭 |
| `DASHCAM_MEM_BUDGET` | 256 MB | 采集缓冲字节预算（reqBuf+resBuf+peek 总量）；`0` = 停采总开关 |
| `DASHCAM_FLUSH_WORKERS` | 2 | 落盘 worker 数（压缩/索引/正则都在 worker） |
| `DASHCAM_QUEUE_CAP` | 256 | 待落盘队列容量（条），满则丢弃计数 |
| `UPSTREAM_MAX_CONNS_PER_HOST` | 2048 | 上游每主机连接上限（转发侧背板） |
| `IDLE_TIMEOUT` | 120s | keep-alive 空闲连接回收（对流式响应零影响） |

128 MiB 用于覆盖 1M tokens 上下文（约 4–5 MB JSON）并给多模态留余量。D-P3 后正文先进内存缓冲再由 worker 落盘，逐条上限属于磁盘防御；内存上限由全局预算（`DASHCAM_MEM_BUDGET`）管住：100 QPS × 平均 4.4s ≈ 183 MB 在途，预算超限触发三层降级（见 §3）。

### 6.2 体积估算

以现有规模（约 5.6k 请求/天）推算：

| 项 | 估算 |
|---|---|
| 请求体 | 平均数 KB 至数百 KB，取决于多轮历史 |
| 响应体 | 非流式与最终文本相当；SSE 原始流约为最终文本的 30–40 倍 |
| 压缩 | JSON/SSE 结构重复度高，gzip 后约为原始 8%–15% |
| 索引 | 约 200 B/行，约 1.1 MB/天 |

SSE 必须压缩：不压缩时单日可达数百 MB，压缩后回到数十 MB 量级。

### 6.3 文件数与保留

| 项 | 数量 |
|---|---|
| 每请求文件（旧布局） | 2（`.req` + `.res`） |
| 每请求文件（D-P5 段式） | ≈0（追加进当日段，每天几十个段/调用方目录） |
| 每天文件 | 旧布局约 1.1 万；段式后为每天几十个段 |

必须配置保留策略，否则 inode 与目录遍历都会劣化。建议按日期目录删除，保留 90 天。清理脚本 `dashcam/clean-dashcam.sh` 已随发布包提供（D-P1，部署见 [03-deployment.md](03-deployment.md) §7）：默认 90 天、`0` 禁用、默认 dry-run、显式 `--confirm` 才删除；段式打包文件位于日期目录内部，整目录删除天然覆盖。

## 7. 看板读取侧（已实现）

读取层与数据库完全隔离：`src/server/dashcam/` 只碰文件系统，不 import `getDb()`；指纹反查走 `src/server/queries/dashcam-tokens.ts`（只读查询层）。

| 层 | 文件 | 职责 |
|---|---|---|
| 路径 | `src/server/dashcam/paths.ts` | `DASHCAM_DIR`、三段白名单、`path.resolve` 前缀校验、东八区日期枚举 |
| 索引 | `src/server/dashcam/index.ts` | NDJSON 容错解析、跨日扫描、页码分页、会话聚合、线程扫描 |
| 正文 | `src/server/dashcam/reader.ts` | 按 `qz` / `rz` 解压、上限截断、后缀不符回退 |
| 归一化 | `src/server/dashcam/normalize.ts` | 四协议 × JSON/SSE → 统一信封 |
| 线程 | `src/server/dashcam/thread.ts` | 消息内容签名 + LCP 差分 → 本轮增量 |
| token | `src/server/dashcam/usage.ts` | 旧数据（索引无字段）的读时水合兜底 |
| 参数/错误 | `src/server/dashcam/query.ts`、`errors.ts` | 参数校验、错误码收敛（不改动全局 `ApiErrorCode`） |
| 路由 | `src/app/api/dashcam/` | sessions（列表）、sessions/[traceId]（详情）、conversations/[sessionKey]（线程） |
| 界面 | `src/app/(console)/users/[id]/dashcam-*.tsx`、`sessions/`、`src/components/dashcam/` | 会话卡片、独立列表页、线程 / 详情抽屉、过滤条、token 胶囊 |

### 7.1 路由

| 路由 | 参数 | 说明 |
|---|---|---|
| `GET /api/dashcam/sessions` | `userId`（必填）、`start` / `end`（Unix 秒或 ISO，左闭右开）、`model`、`status`、`stream`、`failed`、`group`（`request` 默认 / `session`）、`page`、`limit`（1–100，默认 20）、`date`（单日，覆盖区间） | 读 `index/<date>.ndjson`，按指纹集合过滤；聚合模式先全量分组再 offset 切片（`total` 准确），请求模式 `total=null` |
| `GET /api/dashcam/sessions/[traceId]` | `date`（必填）、`userId`（必填）、`fp`（消歧）、`prev` / `prevDate`（线程增量） | 校验 trace/date/fp + 解析前缀，读 blob 归一化；同日同名 trace 多条返回 409；`prev` 提供 时计算相对上一轮的消息增量 |
| `GET /api/dashcam/conversations/[sessionKey]` | `userId`、`start` / `end` | 会话键下全部轮次（升序）；只读索引，叠加指纹过滤防越权；`MAX_THREAD_TURNS=200` |

三个约束：

- 参数名用 `start` / `end`（与看板其余接口一致），早期草案的 `from` / `to` 未采用；
- `DASHCAM_DIR` 未配置或不可读时列表返回 **200 + `available:false`**（可选能力，不显示成错误态），详情返回 404；
- 不实现 `DELETE /api/dashcam/sessions/[traceId]`：看板对记录目录只读（`:ro` 挂载），合规删除由运维按目录清理。

三个路由复用现有登录会话守卫（`src/proxy.ts`），不需要豁免。错误语义：`invalid_query`(400)、`not_found`(404，越权与不存在同响应)、`ambiguous_trace`(409)、`dashcam_read_failed`(500)。

**分页演进**：早期草案用 cursor（`base64url` 时间戳 + trace + 指纹），实测请求级 cursor 会让聚合行在跨页重复（会话排序键是最后活动时间），已移除；现行全部为页码翻页（`page` / `limit` / `total`），详见 [05-dashboard-plan.md](05-dashboard-plan.md) §3.1。

### 7.2 读取路径

```text
用户选择 → 指纹目录 → index/<date>.ndjson 过滤 u → trace 列表（含 m/s/ms/ft）
        → 点击某条 → 索引行带 seg？
           ├─ 是：blobs/<date>/<u>/<seg> 1 次 open + 按需 pread（D-P5 段式）
           └─ 否：blobs/<date>/<u>/<trace>.req[.gz] + .res[.gz]（旧布局）
        → 归一化 → 渲染
```

列表页只读索引，不打开 blob；详情页才解压正文。旧布局按 `qz` / `rz` 决定是否 gunzip，标记与实际文件不符（索引先于 rename 完成的极小窗口）时回退试另一后缀；段式按记录头 flags 决定解压，头部不符 / `ln` 与索引不一致 / payload 被截断一律按记录缺失处理。

### 7.3 检索边界

| 需求 | 可行性 |
|---|---|
| 某用户某天的会话列表 | 高，单文件顺序扫描（已实现，单日约 1.1 MB，短 TTL 缓存解析结果） |
| 某次请求的完整内容 | 高，直接读两个 blob（已实现） |
| 全库关键词搜索 | 低，需遍历全部 blob；如成为刚需，另建一层 SQLite 索引（仍不写 PostgreSQL） |
| 按模型/状态过滤 | 中，索引已含 `m` / `s`，先过滤再读正文（已实现，另支持 `stream` / `failed`） |

### 7.4 归一化信封（已实现）

代理存原始协议字节，归一化在看板侧完成，避免协议适配改动牵连代理。目标结构：

```json
{
  "schema": "newapi.dashcam.v1",
  "traceId": "0123456789abcdef0123456789abcdef",
  "request": {
    "path": "/v1/chat/completions",
    "protocol": "openai-chat",
    "model": "gpt-4o-mini",
    "stream": true,
    "messages": [
      { "seq": 0, "messageIndex": 0, "role": "system", "kind": "text", "text": "..." },
      { "seq": 1, "messageIndex": 1, "role": "user", "kind": "text", "text": "..." }
    ],
    "tools": [{ "name": "get_weather", "description": "..." }],
    "truncated": false,
    "bytes": 87,
    "parseError": "request_truncated"
  },
  "response": {
    "status": 200,
    "finishReason": "stop",
    "outputs": [
      { "seq": 2, "messageIndex": 0, "role": "assistant", "kind": "text", "text": "..." }
    ],
    "usage": { "promptTokens": 12, "completionTokens": 9, "totalTokens": 21, "cachedTokens": 0, "cacheWriteTokens": 0 },
    "error": { "code": "model_not_found", "type": "new_api_error", "message": "..." },
    "stream": { "events": 6, "done": true },
    "truncated": false,
    "bytes": 280
  },
  "meta": { "truncated": 0, "latencyMs": 51, "firstTokenMs": 14 }
}
```

设计要点：

- `kind` 区分 `text` / `tool_call` / `tool_result` / `image`，避免纯文本假设丢结构。
- `seq` 显式序号且在整份信封内**全局递增**（请求块在前，响应块续号）；`message_index` 保留原始消息序号。
- `schema` 版本号，协议演进时兼容旧数据。
- 图片 base64 不落正文，仅留 `mime`、`bytes`、`sha256`。
- 错误体（401/503 的 `{error:{…}}`）归入 `response.error`，不视为解析失败；截断或不可解析时给 `parse_error`，原始报文另行返回（受 `DASHCAM_RAW_PREVIEW_BYTES` 限制），界面不尝试"修复"。
- 流式响应按 `data:` 行解析；`usage` 常由 `choices: []` 的独立块下发，按最后一个带 `usage` 的块取值。两种形态归一化后结构一致。

### 7.5 与早期规划的差异

| 项 | 规划 | 实现 |
|---|---|---|
| `DASHCAM_DIR` 默认值 | 缺省指向 `<cwd>/data/dashcam` | 仅显式配置时启用（未配置 = 关闭），避免"忘挂载"伪装成"无数据" |
| `include=raw` | 可选返回原始报文 | 始终返回（截断后），界面需要原始报文页签 |
| 分页 cursor | 未定义 | `base64url(JSON)`，毫秒时间戳 + trace + 指纹；秒级会把同一秒的多条压成并列 |
| 仅错误筛选 | 未定义 | `failed=true`（`status >= 400`）；`status` 仍支持精确码 |
| 无法归属统计 | 未定义 | 已扫描日期内 `unmatched` 计数（无效/匿名 key），不受分页早停影响 |

## 8. 与 New API 日志的关联

**v1 不实现关联。** 原方案设想的 `trace ↔ logs.request_id` 依赖 New API 在响应头回传 `X-Oneapi-Request-Id`，但代理**只落 body 与索引，不落任何响应头**——该关联在当前数据结构下拿不到数据。错误响应体里的 `request id: …` 只是文案，不能作为可靠主键。

指纹反查（`tokens.key`）已足以把会话归属到用户，关联日志不是身份判定的一部分，也不应退化为时间窗匹配（那会把弱一致性带进身份判断）。如后续确需关联，前置条件是代理落响应头并写进索引，属采集侧改动。

| 优先级 | 方式 | 状态 |
|---|---|---|
| 1 | trace ↔ `logs.request_id` | 不实现：代理未落响应头 |
| 2 | 指纹 → `tokens.key` → `user_id` | 已实现（确定性相等，无时间窗） |
| 3 | 仅按时间窗近似 | 不使用：会引入错配风险 |
