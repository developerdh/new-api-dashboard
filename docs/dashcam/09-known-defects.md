# dashcam 已知缺陷与边界

> 本文只登记状态、影响与出处，不复述设计背景。设计基线见 [02-design.md](02-design.md)，客户端识别见 [08-session-aggregation-design.md](08-session-aggregation-design.md)。

## 1. 归属（会话记录 → 用户）

| # | 现象 | 影响 | 状态 | 出处 |
|---|---|---|---|---|
| A1 | 请求只带 `x-api-key` 时采集记录 `u=_anon`，用户详情页查不到会话 | 有使用记录但无会话，归属审计缺失；计费与使用统计不受影响 | **已修复**（本次 change）：按 New API 归一语义识别凭据，采集侧归一为 `Bearer <key>`，看板生成双形态别名 | [02-design.md](02-design.md) §4.6 |
| A2 | 历史 `_anon` 记录无法归属到用户 | 历史会话存在可见空窗 | **接受**：不回填、不按时间窗强归属（并发会错配）；修复只保证后续请求 | [02-design.md](02-design.md) §4.2 |
| A3 | `DASHCAM_TOKEN_HEADER_PREFIX` 与实际凭据形态不一致 | 该 token 的会话全部查不到（漏配，不错配到他人） | **已改善**：默认双形态 `Bearer sk-,sk-`；配置错误仍为漏配 | [03-deployment.md](03-deployment.md) §9 |
| A4 | 看板缺少 `tokens` 表读权限 | 会话列表为空并提示"无法反查指纹" | **降级处理**：不报 500，界面明示原因 | [03-deployment.md](03-deployment.md) §9 |
| A5 | 代理无法获知 `user_id` | 目录按调用方指纹分组，需由看板反查 | **设计约束**：New API 不透传用户身份，不可改 | [02-design.md](02-design.md) §4.2 |
| A6 | 上游拨号失败时请求体不落盘（`rq=0`） | 正文缺失 | **接受**：`e` 字段含完整错误，不影响排障 | [03-deployment.md](03-deployment.md) §9 |
| A7 | 客户端断开可能留下半截响应 | 正文不完整 | **已缓解**：索引 `tr` 位（bit3 收尾断开）与 `s` 辅助判断 | [02-design.md](02-design.md) §5 |

## 2. 客户端识别（索引 `h`）

| # | 现象 | 影响 | 状态 | 出处 |
|---|---|---|---|---|
| C1 | trae 未内置识别规则 | 流量不聚合（`h` 缺省） | **规划**：走样本分析路径后加入内置表 | [08-session-aggregation-design.md](08-session-aggregation-design.md) §15 L3 |
| C2 | UA 前缀识别依赖 `deepseek-harness/`、`claude-cli/` 等专属前缀 | 供应商改 UA 即识别失效 | **可发现**：`h` 缺失即失效信号，规则表可收紧 | [08-session-aggregation-design.md](08-session-aggregation-design.md) §15 L4 |
| C3 | 会话头与 body 键可被客户端伪造 | 跨工具 / 跨会话错误聚合 | **接受**：内网审计场景威胁模型一致，文档明示 | [08-session-aggregation-design.md](08-session-aggregation-design.md) §15 L1 |
| C4 | `begin` 拷贝 11 个候选头增加每请求开销 | 纳秒级查找与短串拷贝 | **接受**：转发路径零影响 | [08-session-aggregation-design.md](08-session-aggregation-design.md) §15 L5 |

## 3. 会话聚合条件（索引 `k`）

| # | 现象 | 影响 | 状态 | 出处 |
|---|---|---|---|---|
| S1 | 会话键落在前 256 KB 之外且距正文尾 >64 KB 时仍不聚合 | 相关请求各自成行 | **已知边界**：双窗口外不扫描；观察 `k` 缺失率，按 §10 补样本后可调整窗口 | [08-session-aggregation-design.md](08-session-aggregation-design.md) §15 L6 |
| S2 | Responses 格式默认携带 `prompt_cache_key` 仅实测证实，未源码级核查 | dsh / pi-ai 升级可能使该行为消失 | **可发现**：`h=dsh` 行 `k` 缺失率突增 | [08-session-aggregation-design.md](08-session-aggregation-design.md) §15 L2 |
| S3 | dsh chat-completions 格式默认无会话键 | 该格式不聚合（换 Responses 格式即聚合） | **行为差异**：pi-ai 适配器源码级 + 实测双重证实，非缺陷 | [08-session-aggregation-design.md](08-session-aggregation-design.md) §14 |
| S4 | 跨零点会话在窄区间只显示一半 | 列表不完整 | **接受**：看板只对所选区间负责 | [05-dashboard-plan.md](05-dashboard-plan.md) §12 |
| S5 | 旧索引无 token 字段 | 行级显示 `—` 或读时水合；会话累计显示 `—` | **已知边界**：存量回填未实现，刻意不回读正文 | [05-dashboard-plan.md](05-dashboard-plan.md) §12 |

## 4. 设计取舍（非缺陷）

| 项 | 口径 | 出处 |
|---|---|---|
| 不带会话键的客户端不聚合 | 各自成行并标「未聚合」，宁少聚合不错聚合 | [05-dashboard-plan.md](05-dashboard-plan.md) §12 |
| 无会话键不生成兜底键 | 看板按 `req:<date>:<trace>` 单条展示，不改变 `k` 语义 | [08-session-aggregation-design.md](08-session-aggregation-design.md) §17.2 |
| 跨工具同值会话键理论上可聚合 | UUID 空间碰撞可忽略，不引入命名空间 | [08-session-aggregation-design.md](08-session-aggregation-design.md) §11.2 |
| 全文检索未实现 | 需遍历全部 blob；如成刚需另建 SQLite 索引（仍不写 PostgreSQL） | [05-dashboard-plan.md](05-dashboard-plan.md) §12 |
| 转发中途代理崩溃不可重试 | 该请求失败；用 nginx failover 兜底 | [02-design.md](02-design.md) §3 |
