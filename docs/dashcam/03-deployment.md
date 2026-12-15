# 构建与部署

new-api-dashcam 的构建、部署、反向代理接入与回滚。设计依据见 [02-design.md](02-design.md)。

只想尽快跑起来？按 [dashcam/QUICKSTART.md](../../dashcam/QUICKSTART.md) 操作即可，本文其余部分是各环节的细节与依据。

本目录只描述采集组件的部署；看板自身的构建与部署见 [../deployment.md](../deployment.md)。

## 1. 环境要求

| 项 | 要求 | 说明 |
|---|---|---|
| Go | 1.22+ | 仅构建期需要；运行时无依赖 |
| 目标平台 | linux/amd64、linux/arm64 | 静态链接，不依赖 libc |
| nginx | ≥ 1.13.4 | 需要 `upstream backup` 与 `$request_id` |
| 磁盘 | 见 §6.3 容量估算 | 建议独立挂载，避免与容器日志抢空间 |

发布产物为静态二进制，目标机不需要安装 Go 运行时、Node、Python 或任何共享库。

## 2. 构建

### 2.1 本地构建

```bash
cd dashcam
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
  go build -trimpath -ldflags="-s -w -X main.version=v0.1.1" -o new-api-dashcam .
```

| 产物 | 体积（实测） |
|---|---|
| `new-api-dashcam`（linux/amd64，`-s -w`） | 6.6 MB |

同一命令换 `GOARCH=arm64` 即可产出 arm64 版本，两条均已实测通过。

### 2.2 使用 Makefile

```bash
make vet      # go vet + gofmt 检查
make build    # 当前平台
make linux    # amd64 + arm64 输出到 dist/
make image    # 容器镜像
```

### 2.3 容器镜像（可选）

官方发布物是非容器包，镜像需自行构建，构建上下文**必须是 `dashcam/` 目录**（仓库根目录的 `.dockerignore` 已排除该目录）：

```bash
cd dashcam
docker build --build-arg VERSION=v0.1.1 -t new-api-dashcam:v0.1.1 .
```

### 2.4 发布流水线

`.github/workflows/release-dashcam.yml`，由 tag `dashcam-v*` 触发，与看板的 `v*` 流水线互不干扰——两套工具链与发布节奏不同，改前端不连带重发代理（决策依据见 [04-decisions.md](04-decisions.md) D9）。

也支持 `workflow_dispatch` 手动触发：输入版本号（如 `v0.1.1`）即自动创建 `new-api-dashcam-<版本>` tag 并发布，用于补发或重发；版本号须以 `v` 开头。

| 步骤 | 内容 |
|---|---|
| 静态检查 | `go vet` + `gofmt -l` 必须为空 |
| 交叉编译 | linux/amd64、linux/arm64 |
| 打包 | 二进制 + `new-api-dashcam.service` + `dashcam.env.example` + `clean-dashcam.sh` + `README.md` |
| 冒烟 | 在干净环境执行 `-version`，并断言 `file` 输出为 `statically linked` |
| 上传 | `*.tar.gz` 与 `SHA256SUMS` |

发布包解压即用，不含容器运行时依赖。

版本号三处一致：tag `dashcam-v0.1.1` → Release 名 `dashcam v0.1.1` → 二进制 `-version` 输出 `v0.1.1`。

代理的 Release 说明由 GitHub 自动生成，不更新根目录 `CHANGELOG.md`（后者仅覆盖看板）；代理侧暂无独立 changelog，以 Release 页为准。

## 3. 配置

全部通过环境变量注入，无配置文件。完整样例见 `dashcam/dashcam.env.example`。

| 变量 | 默认 | 运维关注点 |
|---|---|---|
| `LISTEN` | `127.0.0.1:3090` | 裸机绑回环；容器内必须 `0.0.0.0:3090` |
| `UPSTREAM` | `http://127.0.0.1:3000` | Docker 场景指向 New API 容器名或 `host.docker.internal` |
| `DASHCAM_DIR` | `./data/dashcam` | 必须可写；看板侧只读挂载同一目录 |
| `CAPTURE_PATHS` | 四个对话路径 | 新增协议时在此追加，其余路径直接放行 |
| `MAX_REQUEST_BYTES` / `MAX_RESPONSE_BYTES` | 128 MiB | 磁盘防御阈值 |
| `GZIP_THRESHOLD` | 64 KiB | `0` 关闭压缩，仅建议排障时使用 |
| `SAMPLE_MODULUS` | `0`（关闭） | 按调用方指纹整体抽样（D-P2）：`sha256(指纹) % N < K` 才采集，被抽中指纹全量记录；`0` = 全量记录。启用时须 `1 ≤ SAMPLE_KEEP ≤ SAMPLE_MODULUS`，否则启动失败 |
| `SAMPLE_KEEP` | `1` | 抽样保留数 K（见上行）；小调用方数量下粒度是「抽中几个指纹」而非精确比例 |
| `DASHCAM_MEM_BUDGET` | 256 MB | 采集缓冲字节预算（D-P3）；超限三层降级，只丢采集不丢转发；`0` = 停采总开关（热停采集，无需重新部署） |
| `DASHCAM_FLUSH_WORKERS` | `2` | 落盘 worker 数（压缩/索引/正则都在 worker 上） |
| `DASHCAM_QUEUE_CAP` | `256` | 待落盘队列容量（条）；队满丢弃并计入 `/healthz` 的 `dropped` |
| `UPSTREAM_MAX_CONNS_PER_HOST` | `2048` | 上游每主机连接上限；超限排队等待而非新建连接 |
| `IDLE_TIMEOUT` | `120s` | keep-alive 空闲连接回收；不影响流式响应（WriteTimeout 仍不设） |

### 3.1 看板侧配置（读取）

看板不写记录目录，只需只读挂载与下列变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `DASHCAM_DIR` | 空（功能关闭） | 与代理的 `DASHCAM_DIR` 指向同一目录；留空时 `/api/dashcam/*` 返回 `available:false` |
| `DASHCAM_TOKEN_HEADER_PREFIX` | `Bearer sk-,sk-` | 指纹重构前缀集合（逗号分隔，兼容单值）；分别对应 `Authorization`/`x-api-key` 归一形态与裸 `sk-` 形态，必须与实际凭据形态一致。前缀字节不做 trim |
| `DASHCAM_MAX_WINDOW_DAYS` | 31 | 列表时间窗上限（天），超限直接 400；配置上限 366 |
| `DASHCAM_MAX_BLOB_BYTES` | 16 MiB | 单文件读取上限（解压后），超出截断并标注 |
| `DASHCAM_RAW_PREVIEW_BYTES` | 256 KiB | 「原始报文」页签预览上限 |
| `DASHCAM_CACHE_TTL_MS` | 30000 | 索引解析结果缓存 TTL |
| `DASHCAM_INDEX_CACHE_MAX_ENTRIES` | 20000 | 超过该条数的日索引不缓存 |
| `DASHCAM_USAGE_HYDRATE_MAX` | 100 | 旧数据（索引无 token 字段）读时水合的单次请求正文数上限（1–300）；新采集数据不触发 |

指纹反查需要一次数据库授权（只读，不建表、不写数据）：

```sql
GRANT SELECT ON tokens TO <dashboard_readonly>;
```

缺权限时读取侧降级：列表返回 `lookupError`，界面提示"无法反查 token 指纹"，不报 500。

### 3.2 配置示例

两种典型形态的最小配置（其余变量取默认值，完整样例见 `dashcam/dashcam.env.example`）。

裸机 systemd——写入 `/etc/dashcam.env`（对应 §4.1）：

```bash
# nginx 与代理同机：监听回环，不对外暴露
LISTEN=127.0.0.1:3090
# new-api 与代理同机
UPSTREAM=http://127.0.0.1:3000
# 采集产物目录（unit 的 ReadWritePaths 已限定此处）；看板用户加入 new-api-dashcam 组后只读访问
DASHCAM_DIR=/var/lib/new-api-dashboard/dashcam
```

容器——写入 `dashcam/.env`（对应 §4.2 / `docker-compose.example.yml`）：

```bash
# 容器内必须绑 0.0.0.0；宿主机侧由 compose 的 ports 限制为回环
LISTEN=0.0.0.0:3090
# new-api 在宿主机时的写法（compose 已注入 host-gateway 映射）
UPSTREAM=http://host.docker.internal:3000
# 与看板容器挂同一 bind mount，看板侧 :ro
DASHCAM_DIR=/app/data/dashcam
```

两种形态只有 `LISTEN`、`UPSTREAM`、`DASHCAM_DIR` 三处不同；采集路径、磁盘上限、压缩阈值等保持默认即可，口径见上文表格与 [dashcam/README.md](../../dashcam/README.md)。

## 4. 部署

### 4.1 systemd（裸机）

```bash
useradd --system --no-create-home --shell /usr/sbin/nologin new-api-dashcam
install -d -o new-api-dashcam -g new-api-dashcam -m 750 /var/lib/new-api-dashboard/dashcam

install -m 0755 new-api-dashcam /opt/dashcam/new-api-dashcam
install -m 0644 new-api-dashcam.service /etc/systemd/system/
install -m 0640 -o root -g new-api-dashcam dashcam.env.example /etc/dashcam.env

systemctl daemon-reload
systemctl enable --now new-api-dashcam
```

unit 已包含加固项：`ProtectSystem=strict`、`PrivateTmp`、`NoNewPrivileges`，且 `ReadWritePaths` 只放记录目录。

看板进程只需读权限：

```bash
usermod -aG new-api-dashcam <看板运行用户>
```

### 4.2 Docker

```bash
cd dashcam
cp dashcam.env.example .env
docker compose -f docker-compose.example.yml up -d --build
```

与看板共部署时，把服务并入根 `docker-compose.yml`，两侧挂同一目录：

```yaml
services:
  dashcam:
    image: new-api-dashcam:v0.1.1
    volumes: ["./data/dashcam:/app/data/dashcam"]
    ports: ["127.0.0.1:3090:3090"]
    restart: unless-stopped

  dashboard:
    volumes:
      - ./data/snapshots:/app/data/snapshots
      - ./data/dashcam:/app/data/dashcam:ro
```

`:ro` 是刻意的：从挂载层保证看板不写入，与“只读数据库”的红线一致。

上游地址的两种写法：

| 拓扑 | `UPSTREAM` | 附加配置 |
|---|---|---|
| New API 在同一 compose | `http://new-api:3000` | 无 |
| New API 在宿主机 | `http://host.docker.internal:3000` | `extra_hosts: ["host.docker.internal:host-gateway"]` |

### 4.3 部署形态组合

| 采集组件 | 看板 | 共享方式 |
|---|---|---|
| systemd | systemd / pm2 | 同一目录 + `new-api-dashcam` 组读权限 |
| 容器 | 容器 | bind mount，看板 `:ro` |
| systemd | 容器 | bind mount 到容器内 |

代理与看板的部署方式互不约束。

## 5. nginx 接入

### 5.1 主配置

```nginx
upstream llm_backend {
    server 127.0.0.1:3090 max_fails=2 fail_timeout=10s;   # new-api-dashcam
    server 127.0.0.1:3000 backup;                          # 直连兜底
    keepalive 64;
}

location /v1/ {
    proxy_pass http://llm_backend;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

    # 与采集索引共用同一 trace
    proxy_set_header X-Trace-Id $request_id;
    add_header       X-Trace-Id $request_id always;

    proxy_next_upstream error timeout http_502 http_503 http_504;
    proxy_request_buffering on;

    proxy_buffering off;        # SSE 必需
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
}
```

### 5.2 参数说明

| 参数 | 作用 | 不设的后果 |
|---|---|---|
| `backup` | 代理不可用时回落直连 | 代理异常直接导致业务中断 |
| `proxy_buffering off` | 关闭响应缓冲 | 流式响应被整段缓冲，首字延迟显著上升 |
| `proxy_request_buffering on` | 缓冲完整请求体再发给上游，代理可一次性读全 body | 请求体以流式小块到达，代理需自行累积 |
| `proxy_set_header X-Trace-Id` | 代理与 nginx 日志共用 trace | 采集数据无法与访问日志对齐 |
| `add_header X-Trace-Id ... always` | 客户端可见 trace | 用户报障时无法定位到具体请求 |

> **勘误**（2026-11-14，依据 nginx `proxy_next_upstream` 文档查证）：`proxy_request_buffering` 与重试无关——它的作用是缓冲请求体便于代理完整读取。带 body 的 POST **不会**因 `error`/`timeout`/`502/503/504` 被重发到 backup：`non_idempotent` 参数未启用时，请求一旦发出（哪怕部分 body），nginx 不再切换 upstream，502/504 直接透传调用方。详见 [06-performance-plan.md](06-performance-plan.md) §7.1。

### 5.3 双 upstream 的语义

nginx 仅对**连接阶段失败**与**响应头阶段失败**执行重试；一旦开始向客户端发送响应体，就不再切换。且带 body 的 POST 在请求发出后不参与 upstream 切换（`non_idempotent` 缺省规则，见 §5.2 勘误）。因此：

- 代理未启动、端口未监听 → 自动切换，业务无感（请求尚未发出，POST 也安全）。
- 代理慢导致的 502/504 → 直接透传调用方，是否重试由调用方决定（与任何网关一致，非本项目引入）。
- 转发中途失败 → 该请求失败，不重试。

这是设计上的已知取舍，见 [02-design.md](02-design.md) §3。

### 5.4 部署顺序

1. 建目录、装二进制、启动代理，`curl /healthz` 通过。
2. 单独验证采集：直接访问 `127.0.0.1:3090` 发一次请求，确认落盘。
3. 修改 nginx upstream，`nginx -t` 通过后 reload。
4. 观察 `error.log` 是否出现代理连接失败，确认 failover 生效。

## 6. 验证

### 6.1 存活与采集

```bash
curl -s http://127.0.0.1:3090/healthz

curl -s http://127.0.0.1:3090/v1/chat/completions \
  -H "Authorization: Bearer sk-test" \
  -H "Content-Type: application/json" \
  -H "X-Trace-Id: 0123456789abcdef0123456789abcdef" \
  -d '{"model":"gpt-4o-mini","stream":true,"messages":[{"role":"user","content":"hi"}]}'

find "$DASHCAM_DIR/blobs" -name '0123456789abcdef*' -type f
tail -1 "$DASHCAM_DIR/index/$(date +%F).ndjson"
```

### 6.2 关键用例

开发机 + 假上游实测结果，部署后应逐项复现：

| 用例 | 期望 |
|---|---|
| SSE 透传 | 客户端按块收到，`ft`（首字节耗时）为毫秒级，无整段缓冲 |
| 内容落盘 | `.req` 与 `.res` 内容与收发一致，索引 `m` / `st` / `s` 正确 |
| 请求截断 | 将 `MAX_REQUEST_BYTES` 调小后，`rq` 等于上限、`tr=1`，但**客户端收到完整响应** |
| 压缩 | 调小 `GZIP_THRESHOLD` 后产物为 `.gz`、`qz`/`rz` 为 `true`，解压后字节数一致 |
| 上游不可达 | 返回 502 JSON，索引记录 `s=502` 与 `e` 错误串 |
| 非白名单路径 | 请求成功但 `blobs/` 无新增文件 |

### 6.3 failover 验证

```bash
systemctl stop new-api-dashcam        # 或 docker stop
curl -sI https://<域名>/v1/models
systemctl start new-api-dashcam
```

停掉代理期间请求应正常返回；`error.log` 出现 connect refused，`fail_timeout` 到期后自动恢复走代理。

## 7. 容量与清理

| 项 | 估算 |
|---|---|
| 每请求文件 | 2（D-P5 段式打包后为每天几十个段文件，见 [06-performance-plan.md](06-performance-plan.md) §13） |
| 每天文件 | 约 1.1 万（按 5.6k 请求/天） |
| 每年文件 | 约 400 万 |
| 索引 | 约 1.1 MB/天 |

### 7.1 清理脚本（clean-dashcam.sh）

随发布包提供（D-P1，[06-performance-plan.md](06-performance-plan.md) §14）。**不部署脚本 / 不配调度则维持现状（无清理）**；组件自身不内置清理逻辑，由运维决定调度方式。

```bash
# dry-run：只打印待删清单与体积，不做任何改动（默认行为）
DASHCAM_DIR=/var/lib/new-api-dashboard/dashcam /opt/dashcam/clean-dashcam.sh

# 确认无误后实际删除（--confirm 必须显式给出）
DASHCAM_DIR=/var/lib/new-api-dashboard/dashcam /opt/dashcam/clean-dashcam.sh --confirm
```

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `DASHCAM_DIR` | 无（必填） | 记录根目录；位置参数可覆盖 |
| `DASHCAM_RETENTION_DAYS` | `90` | 保留天数；`0` = 禁用清理 |

行为与安全边界：

- 删除对象 = 早于保留期的 `blobs/<YYYY-MM-DD>/` 整目录 + 同寿命的 `index/<YYYY-MM-DD>.ndjson`；过期与否按**目录名中的日期**判定（不看 mtime）。
- 同时回收 `blobs/`、`index/` 下的 `*.tmp` 残留（采集中断产物，含 `.gz.tmp`），残留回收不区分日期。
- 非 `YYYY-MM-DD` 命名的目录/文件一律不动并逐条提示，等人工确认。
- 全部待删路径由脚本按 `DASHCAM_DIR` 构造并经日期格式校验，不接收外部路径。
- 保留期应大于看板查询窗口上限（`DASHCAM_MAX_WINDOW_DAYS` 默认 31），90 天留有余量；配置 ≤31 时脚本告警。

### 7.2 调度示例（systemd timer）

清理脚本以 `new-api-dashcam` 用户运行（记录目录属主，删除无需 root）：

```ini
# /etc/systemd/system/clean-dashcam.service
[Unit]
Description=Clean expired new-api-dashcam capture data

[Service]
Type=oneshot
User=new-api-dashcam
EnvironmentFile=/etc/dashcam.env
ExecStart=/opt/dashcam/clean-dashcam.sh --confirm
```

```ini
# /etc/systemd/system/clean-dashcam.timer
[Unit]
Description=Run clean-dashcam daily

[Timer]
OnCalendar=*-*-* 04:30:00
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
systemctl daemon-reload
systemctl enable --now clean-dashcam.timer
```

`EnvironmentFile=/etc/dashcam.env` 复用代理的配置文件，脚本只读其中的 `DASHCAM_DIR` 与 `DASHCAM_RETENTION_DAYS`。

### 7.3 调度示例（cron）

```cron
# 每天 04:30 清理，保留 90 天；先手动 dry-run 确认过再上线
30 4 * * * new-api-dashcam  DASHCAM_DIR=/var/lib/new-api-dashboard/dashcam  /opt/dashcam/clean-dashcam.sh --confirm >> /var/log/dashcam-clean.log 2>&1
```

## 8. 回滚

| 动作 | 影响 |
|---|---|
| 还原 nginx upstream（去掉 3090 主节点） | 立即回到直连，代理可停可留 |
| 停止代理进程 | 依赖 failover 兜底，业务无感 |
| 降级代理版本 | 产物格式向后兼容（目录与索引字段只增不改），旧数据仍可读 |
| 删除采集数据 | 只影响历史追溯，不影响看板统计（统计走 PostgreSQL） |

采集数据不在数据库中，回滚不涉及任何 schema 或数据迁移。

## 9. 已知问题

| 问题 | 影响 | 处理 |
|---|---|---|
| 转发中途崩溃不可重试 | 该请求失败 | 设计取舍，见 [02-design.md](02-design.md) §3 |
| 上游拨号失败时请求体不落盘 | 索引 `rq=0` | 不影响排障，`e` 字段含完整错误 |
| 代理无法获知 `user_id` | 目录按调用方指纹分组 | 看板按 `tokens.key` 反查，见 [02-design.md](02-design.md) §4.2 |
| 客户端断开可能留下半截响应 | 正文不完整 | 索引 `tr` 位与 `s` 可辅助判断 |
| 清理脚本未部署 | 长期运行磁盘持续增长 | 随发布包提供 `clean-dashcam.sh`（§7），是否部署与调度由运维决定 |
| 看板缺少 `tokens` 读权限 | 会话列表为空并提示"无法反查指纹" | 按 §3.1 授权；无权限时降级，不报 500 |
| 指纹前缀与调用方不一致 | 该 token 的会话全部查不到（漏配，不会错配） | 核对 `DASHCAM_TOKEN_HEADER_PREFIX` |
| nginx failover 未经生产验证 | 首次上线存在未知行为 | 按 §5.4 顺序灰度，先观察 error.log |
