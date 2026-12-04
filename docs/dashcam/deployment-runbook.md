# dashcam 升级 runbook（排空后重启）

## 适用范围

升级 `new-api-dashcam` 时：

- 在途请求不中断；
- 采集有空窗：切流期间请求由 nginx 备份 `new-api:3000` 处理，不产生采集记录；
- 不修改采集数据目录，不回填历史索引。

## 前置条件

- 新镜像已构建并拉到目标机器，版本按 R3 命名为 `<基础版本>-dev.<序号>`（发布版用正式版本号）。
- 旧镜像 tag 保留，可用于回滚。
- 已有 `nginx -T` 可编辑 upstream 配置；当前配置为 `/data/nginx/conf/idea/new-api.conf`。
- 选择低峰窗口执行。

## 步骤

1. 临时把 3090 标为 `down`，不再接收新请求：

   ```nginx
   upstream llm_backend {
       server 127.0.0.1:3090 down;
       server 127.0.0.1:3000 backup;
       keepalive 64;
   }
   ```

   ```bash
   nginx -s reload
   ```

2. 等在途连接排空：

   ```bash
   ss -tnp | grep ':3090'
   ```

   等到无 ESTABLISHED 连接。若只剩 idle keepalive，最多再等 `IDLE_TIMEOUT`（当前 120 s），或再 reload 一次促使旧 worker 退出。

3. 停旧容器，用新镜像重建容器。保持 env、挂载、端口 `127.0.0.1:3090:3090` 与原来一致。

4. 验证新进程：

   ```bash
   curl -s http://127.0.0.1:3090/healthz
   ```

   确认 `version` 为新版本，`ok` 为 `true`。

5. 去掉 `down`，恢复采集：

   ```nginx
   upstream llm_backend {
       server 127.0.0.1:3090 max_fails=2 fail_timeout=10s;
       server 127.0.0.1:3000 backup;
       keepalive 64;
   }
   ```

   ```bash
   nginx -s reload
   ```

6. 确认新索引行继续写入：

   ```bash
   tail -n 5 /data/new-api-dashboard/data/dashcam/index/$(date +%F).ndjson
   ```

## 回滚

1. 再次把 3090 标 `down`，`nginx -s reload`。
2. 确认 3090 无 ESTABLISHED 连接。
3. 停新容器，用旧镜像重建。
4. `healthz` 确认回到旧版本。
5. 去掉 `down`，`nginx -s reload`。

## 边界

- 采集空窗 = 步骤 1 到步骤 5 的时间，包含排空等待。
- 只有步骤 2 真正等到所有在途流结束，才能保证请求零中断。
- `proxy_read_timeout=7200s`，长 SSE 最长可能挂 2 小时。若提前停止，15 s 优雅窗口后仍会切断在途流。
- 不要直接 `docker stop` 跳过切流步骤。
