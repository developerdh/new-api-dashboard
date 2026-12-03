import { describe, expect, it } from "vitest";

import { extractUserInputs, userInputKey } from "@/components/dashcam/thread-user-inputs";
import type { DashcamBlock, DashcamSessionDetail } from "@/server/dashcam/types";

function block(patch: Partial<DashcamBlock> = {}): DashcamBlock {
  return {
    seq: 1,
    messageIndex: 1,
    role: "user",
    kind: "text",
    text: "帮我查一下天气",
    ...patch,
  } as DashcamBlock;
}

function detail(input: {
  messages: DashcamBlock[];
  news?: DashcamBlock[];
  continuous?: boolean;
  reason?: "prev_missing" | "prev_parse_failed";
  truncated?: boolean;
  parseError?: string;
}): DashcamSessionDetail {
  return {
    envelope: {
      schema: "newapi.dashcam.v1",
      traceId: "trace-1",
      request: {
        path: "/v1/chat/completions",
        protocol: "openai-chat",
        model: "gpt-4o",
        stream: false,
        messages: input.messages,
        truncated: input.truncated ?? false,
        bytes: 100,
        ...(input.parseError === undefined ? {} : { parseError: input.parseError }),
      },
      response: { status: 200, outputs: [], truncated: false, bytes: 10 },
      meta: {
        truncated: 0,
        latencyMs: 1,
        firstTokenMs: 0,
        capturedAt: "2026-11-30T00:00:00Z",
        requestBytes: 100,
        responseBytes: 10,
        gzip: { request: false, response: false },
      },
    },
    raw: { request: "", response: "", requestTruncated: false, responseTruncated: false },
    ...(input.news === undefined
      ? {}
      : {
          delta: {
            prevTraceId: "prev",
            priorMessages: input.messages.length,
            commonPrefix: 0,
            news: input.news,
            continuous: input.continuous ?? true,
          },
        }),
  };
}

describe("userInputKey", () => {
  it("seq 与 messageIndex 不参与签名", () => {
    const a = block();
    const b = block({ seq: 99, messageIndex: 42 });
    expect(userInputKey(b)).toBe(userInputKey(a));
  });

  it("角色与正文不同则签名不同", () => {
    expect(userInputKey(block({ role: "assistant" }))).not.toBe(userInputKey(block()));
    expect(userInputKey(block({ text: "另一句" }))).not.toBe(userInputKey(block()));
  });
});

describe("extractUserInputs", () => {
  it("重发的同一提示词只保留一条，非用户块被忽略", () => {
    const first = block({ seq: 1 });
    const result = extractUserInputs(
      detail({
        messages: [first, block({ seq: 2, role: "assistant" }), block({ seq: 3 })],
      }),
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.text).toBe("帮我查一下天气");
    expect(result.degraded).toBe(false);
  });

  it("增量可信时末轮新增项被标识", () => {
    const fresh = block({ seq: 3, text: "这是新问题" });
    const result = extractUserInputs(
      detail({ messages: [block({ seq: 1 }), fresh], news: [fresh] }),
    );
    expect(result.items.map((item) => item.isFresh)).toEqual([false, true]);
  });

  it("增量不可信时不标末轮新增且标记降级", () => {
    const fresh = block({ seq: 3, text: "这是新问题" });
    const result = extractUserInputs(
      detail({ messages: [block({ seq: 1 }), fresh], news: [fresh], continuous: false }),
    );
    expect(result.items.map((item) => item.isFresh)).toEqual([false, false]);
    expect(result.degraded).toBe(true);
  });

  it("图片与空正文给出可读占位且不丢项", () => {
    const image = block({
      seq: 2,
      kind: "image",
      text: undefined,
      image: { mime: "image/png", bytes: 2048, sha256: "abc" },
    });
    const empty = block({ seq: 3, text: "  ", kind: "other" });
    const result = extractUserInputs(detail({ messages: [image, empty] }));
    expect(result.items).toHaveLength(2);
    expect(result.items[0]?.text).toContain("[图片]");
    expect(result.items[1]?.text).toBe("[无文本内容]");
  });
});
