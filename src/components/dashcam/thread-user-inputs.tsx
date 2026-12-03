"use client";

/**
 * 「用户输入」视图：从末轮完整请求中抽取用户内容块。
 *
 * 同一会话每轮都会重发完整历史，因此末轮 request.messages 本身就是可见提示词的超集。
 * 去重键刻意不依赖 node:crypto（服务端的 blockSignature 客户端不可导入）。
 */
import { useMemo } from "react";

import { formatBytes } from "@/lib/format";
import type { DashcamBlock, DashcamSessionDetail } from "@/server/dashcam/types";

export interface UserInputItem {
  key: string;
  text: string;
  kind: DashcamBlock["kind"];
  /** 该内容是否为末轮相对更早一轮新增 */
  isFresh: boolean;
}

/** 客户端可用的内容签名：只取语义字段，seq / messageIndex 不参与。 */
export function userInputKey(block: DashcamBlock): string {
  return [
    block.role,
    block.kind,
    block.text ?? "",
    block.tool?.name ?? "",
    block.tool?.arguments ?? "",
    block.tool?.callId ?? "",
    block.image === undefined ? "" : `${block.image.mime}:${block.image.sha256}`,
  ].join("\u0000");
}

function userInputText(block: DashcamBlock): string {
  if (block.kind === "image") {
    return `[图片] ${block.image?.mime ?? "unknown"} · ${formatBytes(block.image?.bytes ?? 0)}`;
  }
  const text = block.text ?? block.tool?.arguments ?? "";
  return text.trim() === "" ? "[无文本内容]" : text;
}

/** 只有当增量可信时才把末轮新增项标出来；裁剪/缺失时整批按回放处理。 */
function freshKeysOf(detail: DashcamSessionDetail): Set<string> {
  const delta = detail.delta;
  if (delta === undefined || !delta.continuous || delta.reason !== undefined) return new Set();
  return new Set(delta.news.filter((block) => block.role === "user").map(userInputKey));
}

export function extractUserInputs(detail: DashcamSessionDetail): {
  items: UserInputItem[];
  degraded: boolean;
} {
  const delta = detail.delta;
  const degraded =
    detail.envelope.request.truncated ||
    detail.envelope.request.parseError !== undefined ||
    delta?.continuous === false ||
    delta?.reason !== undefined;
  const freshKeys = freshKeysOf(detail);
  const seen = new Set<string>();
  const items: UserInputItem[] = [];

  for (const block of detail.envelope.request.messages) {
    if (block.role !== "user") continue;
    const key = userInputKey(block);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      key,
      text: userInputText(block),
      kind: block.kind,
      isFresh: freshKeys.has(key),
    });
  }

  return { items, degraded };
}

export function ThreadUserInputs({
  detail,
  query,
}: {
  detail: DashcamSessionDetail | undefined;
  query: string;
}) {
  const result = useMemo(
    () => (detail === undefined ? { items: [], degraded: false } : extractUserInputs(detail)),
    [detail],
  );
  const keyword = query.trim().toLowerCase();
  const shown = keyword === ""
    ? result.items
    : result.items.filter((item) => item.text.toLowerCase().includes(keyword));

  return (
    <div className="flex flex-col gap-2">
      {result.degraded ? (
        <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[11px] leading-5 text-muted-foreground">
          更早一轮正文不可读或上下文已被裁剪，仅列出末轮请求中仍可见的用户内容。
        </p>
      ) : null}
      {shown.length === 0 ? (
        <p className="rounded-lg border border-dashed px-3 py-6 text-center text-xs text-muted-foreground">
          {detail === undefined ? "正在读取末轮正文…" : "没有匹配的用户输入。"}
        </p>
      ) : (
        shown.map((item) => (
          <div
            key={item.key}
            data-testid="thread-user-input-item"
            className="rounded-xl border px-3 py-2.5"
          >
            <div className="mb-1 flex items-center gap-2 text-[10px] text-muted-foreground">
              <span className="rounded-md bg-info/15 px-1.5 py-0.5 text-info">用户</span>
              <span>{item.isFresh ? "末轮新增" : "上下文回放"}</span>
              {item.kind === "image" ? <span>image</span> : null}
            </div>
            <p className="text-[13px] leading-relaxed whitespace-pre-wrap break-words">{item.text}</p>
          </div>
        ))
      )}
    </div>
  );
}
