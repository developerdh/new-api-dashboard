import { describe, expect, it } from "vitest";

import { mergeThreadPages, sortTurnsDescending } from "@/components/dashcam/thread-page";
import type { DashcamThreadTurn } from "@/server/dashcam/types";

function turn(index: number, traceId = `trace-${index}`): DashcamThreadTurn {
  return {
    index,
    sessionKey: "0123456789abcdef",
    fingerprint: "dbbbf1891a47",
    date: "2026-11-30",
    traceId,
    startedAt: "2026-11-30T00:00:00+08:00",
    startedAtEpoch: index,
    model: "gpt-4o",
    status: 200,
    stream: false,
    durationMs: 1,
    firstTokenMs: 0,
    path: "/v1/chat/completions",
    requestBytes: 1,
    responseBytes: 1,
    requestTruncated: false,
    responseTruncated: false,
    clientAborted: false,
    clientEosClosed: false,
    gzip: { request: false, response: false },
    prev: index === 1 ? null : { traceId: `trace-${index - 1}`, date: "2026-11-30" },
  };
}

describe("mergeThreadPages", () => {
  it("去重并按全局序号升序合并", () => {
    const loaded = [turn(139), turn(200)];
    const incoming = [turn(138), turn(139)];
    expect(mergeThreadPages(loaded, incoming).map((item) => item.index)).toEqual([138, 139, 200]);
  });

  it("不修改入参数组", () => {
    const loaded = [turn(2)];
    const snapshot = [...loaded];
    mergeThreadPages(loaded, [turn(1)]);
    expect(loaded).toEqual(snapshot);
  });
});

describe("sortTurnsDescending", () => {
  it("按全局序号递减且保持原数组不变", () => {
    const loaded = [turn(1), turn(3), turn(2)];
    expect(sortTurnsDescending(loaded).map((item) => item.index)).toEqual([3, 2, 1]);
    expect(loaded.map((item) => item.index)).toEqual([1, 3, 2]);
  });
});
