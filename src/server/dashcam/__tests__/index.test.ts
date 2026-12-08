import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { clearCache } from "@/server/cache";
import {
  decodeCursor,
  encodeCursor,
  groupConversations,
  parseIndexLine,
  parseIndexText,
  scanConversations,
  scanSessions,
  scanThread,
} from "@/server/dashcam/index";
import { parseThreadCursor } from "@/server/dashcam/query";
import type { DashcamSessionRow } from "@/server/dashcam/types";

const FP_A = "dbbbf1891a47";
const FP_B = "aaaaaaaaaaaa";
const T1 = "0123456789abcdef0123456789abcdef";
const T2 = "fedcba9876543210fedcba9876543210";
const T3 = "11111111111111111111111111111111";
const T4 = "22222222222222222222222222222222";
/** 会话键哈希（16 位十六进制） */
const S1 = "0123456789abcdef";
const S2 = "fedcba9876543210";

function entry(trace: string, fp: string, iso: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    t: trace,
    u: fp,
    d: iso,
    p: "/v1/chat/completions",
    m: "gpt-4o-mini",
    s: 200,
    st: false,
    ms: 12,
    ft: 10,
    rq: 100,
    rs: 200,
    qz: false,
    rz: false,
    tr: 0,
    ip: "127.0.0.1",
    ...extra,
  });
}

let dir = "";

beforeEach(async () => {
  clearCache();
  dir = await mkdtemp(join(tmpdir(), "dashcam-index-"));
  await mkdir(join(dir, "index"), { recursive: true });
  const lines = [
    entry(T1, FP_A, "2026-11-13T09:00:00+08:00", { k: S1 }),
    entry(T2, FP_A, "2026-11-13T10:00:00+08:00", { st: true, s: 503, m: "gpt-4o", k: S1 }),
    entry(T3, FP_B, "2026-11-13T11:00:00+08:00", { k: S2 }),
    "{broken json",
    // 末尾半行：模拟正在追加
    '{"t":"22222222222222222222222222222222","u":"'+FP_A+'","d":"2026-11-13T12:00:00+08:00"',
  ];
  await writeFile(join(dir, "index", "2026-11-13.ndjson"), lines.join("\n"), "utf8");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  clearCache();
});

const START = Math.floor(Date.parse("2026-11-13T00:00:00+08:00") / 1000);
const END = Math.floor(Date.parse("2026-11-14T00:00:00+08:00") / 1000);

function scan(overrides: Partial<Parameters<typeof scanSessions>[0]> = {}) {
  return scanSessions({
    dir,
    start: START,
    end: END,
    maxDays: 31,
    fingerprints: new Set([FP_A]),
    knownFingerprints: new Set([FP_A, FP_B]),
    limit: 50,
    ...overrides,
  });
}

describe("索引解析", () => {
  it("单行解析：合法行保留，坏行返回 null", () => {
    const parsed = parseIndexLine(entry(T1, FP_A, "2026-11-13T09:00:00+08:00"));
    expect(parsed?.t).toBe(T1);
    expect(parsed?.tr).toBe(0);
    expect(parseIndexLine("{oops")).toBeNull();
    expect(parseIndexLine(JSON.stringify({ t: "short", u: FP_A, d: "x" }))).toBeNull();
  });

  it("整份文本：坏行计数、末尾半行丢弃", () => {
    const result = parseIndexText(
      [entry(T1, FP_A, "2026-11-13T09:00:00+08:00"), "{bad", '{"t":"abc"'].join("\n"),
    );
    expect(result.entries).toHaveLength(1);
    expect(result.badLines).toBe(1);
    expect(result.partialTail).toBe(true);
  });
});

describe("scanSessions", () => {
  it("只返回目标用户的条目，按时间倒序", async () => {
    const result = await scan();
    expect(result.rows.map((row) => row.traceId)).toEqual([T2, T1]);
    expect(result.scannedDates).toEqual(["2026-11-13"]);
  });

  it("统计无法归属任何用户的指纹", async () => {
    const result = await scan({ knownFingerprints: new Set([FP_A]) });
    expect(result.unmatched).toBe(1);
  });

  it("按形态 / 状态 / 模型过滤", async () => {
    expect((await scan({ stream: true })).rows.map((r) => r.traceId)).toEqual([T2]);
    expect((await scan({ failedOnly: true })).rows.map((r) => r.traceId)).toEqual([T2]);
    expect((await scan({ status: 200 })).rows.map((r) => r.traceId)).toEqual([T1]);
    expect((await scan({ model: "gpt-4o" })).rows.map((r) => r.traceId)).toEqual([T2]);
  });

  it("cursor 翻页不重复、不丢行", async () => {
    const first = await scan({ limit: 1 });
    expect(first.rows.map((r) => r.traceId)).toEqual([T2]);
    expect(first.nextCursor).not.toBeNull();
    expect(first.hasMore).toBe(true);

    const second = await scan({ limit: 1, cursor: decodeCursor(first.nextCursor ?? "") });
    expect(second.rows.map((r) => r.traceId)).toEqual([T1]);
    expect(second.nextCursor).toBeNull();
  });

  it("cursor 编解码稳定（毫秒精度）", () => {
    const at = Date.parse("2026-11-13T10:00:00.123+08:00");
    const encoded = encodeCursor({ at, trace: T1, fp: FP_A });
    expect(decodeCursor(encoded)).toEqual({ at, trace: T1, fp: FP_A });
    expect(() => decodeCursor("!!!")).toThrow();
  });

  it("offset 翻页：跳过的条数不重复出现在下一页", async () => {
    const first = await scan({ limit: 1 });
    expect(first.rows.map((r) => r.traceId)).toEqual([T2]);
    expect(first.skipped).toBe(0);

    const second = await scan({ limit: 1, offset: 1 });
    expect(second.rows.map((r) => r.traceId)).toEqual([T1]);
    expect(second.skipped).toBe(1);
    expect(second.hasMore).toBe(false);
  });

  it("日索引缺失时返回空结果而不报错", async () => {
    const result = await scan({
      start: Math.floor(Date.parse("2026-11-10T00:00:00+08:00") / 1000),
      end: Math.floor(Date.parse("2026-11-11T00:00:00+08:00") / 1000),
    });
    expect(result.rows).toEqual([]);
    expect(result.scannedDates).toEqual([]);
  });
});

describe("tr 位客户端断开位解码（D6）", () => {
  it("scanSessions：bit4 中断 / bit8 收尾断开 / 1、2 截断位互不干扰", async () => {
    // 索引文件以换行收尾：末行缺 `\n` 会被当作正在追加的半行丢弃（parseIndexText 语义）
    const text = [
      entry(T1, FP_A, "2026-11-13T09:00:00+08:00", { tr: 4 }),
      entry(T2, FP_A, "2026-11-13T10:00:00+08:00", { tr: 3 }),
      entry(T3, FP_A, "2026-11-13T11:00:00+08:00", { tr: 6 }),
      entry(T4, FP_A, "2026-11-13T12:00:00+08:00", { tr: 8 }),
    ].join("\n") + "\n";
    await writeFile(join(dir, "index", "2026-11-13.ndjson"), text, "utf8");
    const result = await scan();
    const byTrace = new Map(result.rows.map((row) => [row.traceId, row]));
    expect(byTrace.get(T1)).toMatchObject({
      clientAborted: true,
      clientEosClosed: false,
      requestTruncated: false,
      responseTruncated: false,
    });
    expect(byTrace.get(T2)).toMatchObject({
      clientAborted: false,
      clientEosClosed: false,
      requestTruncated: true,
      responseTruncated: true,
    });
    expect(byTrace.get(T3)).toMatchObject({
      clientAborted: true,
      clientEosClosed: false,
      requestTruncated: false,
      responseTruncated: true,
    });
    expect(byTrace.get(T4)).toMatchObject({
      clientAborted: false,
      clientEosClosed: true,
      requestTruncated: false,
      responseTruncated: false,
    });
  });

  it("scanThread：线程轮次同样解码断开位", async () => {
    await writeFile(
      join(dir, "index", "2026-11-13.ndjson"),
      [
        entry(T1, FP_A, "2026-11-13T09:00:00+08:00", { k: S1, tr: 4 }),
        entry(T2, FP_A, "2026-11-13T10:00:00+08:00", { k: S1, tr: 8 }),
      ].join("\n") + "\n",
      "utf8",
    );
    const thread = await scanThread({
      dir,
      sessionKey: S1,
      fingerprints: new Set([FP_A]),
      start: START,
      end: END,
      maxDays: 31,
    });
    expect(thread.turns[0]).toMatchObject({
      clientAborted: true,
      clientEosClosed: false,
      requestTruncated: false,
      responseTruncated: false,
    });
    expect(thread.turns[1]).toMatchObject({
      clientAborted: false,
      clientEosClosed: true,
    });
  });
});

describe("h 字段 harness 解码（08 会话聚合）", () => {
  it("parseIndexLine：合法 h 保留，非法值丢弃", () => {
    const at = "2026-11-13T09:00:00+08:00";
    expect(parseIndexLine(entry(T1, FP_A, at, { h: "codex" }))?.h).toBe("codex");
    expect(parseIndexLine(entry(T1, FP_A, at, { h: "claude-code" }))?.h).toBe("claude-code");
    // 词表外的新词宽松放行（供应商演进加词不要求看板同步发版）
    expect(parseIndexLine(entry(T1, FP_A, at, { h: "zcode" }))?.h).toBe("zcode");
    // 非法值：大写 / 超长 / 非法字符 / 非字符串
    expect(parseIndexLine(entry(T1, FP_A, at, { h: "Codex" }))?.h).toBeUndefined();
    expect(parseIndexLine(entry(T1, FP_A, at, { h: "a".repeat(33) }))?.h).toBeUndefined();
    expect(parseIndexLine(entry(T1, FP_A, at, { h: "co dex" }))?.h).toBeUndefined();
    expect(parseIndexLine(entry(T1, FP_A, at, { h: 42 }))?.h).toBeUndefined();
    // 旧行无 h 自然缺省
    expect(parseIndexLine(entry(T1, FP_A, at))?.h).toBeUndefined();
  });

  it("scanSessions 与 scanThread 都解码 harness", async () => {
    const text = [
      entry(T1, FP_A, "2026-11-13T09:00:00+08:00", { k: S1, h: "codex" }),
      entry(T2, FP_A, "2026-11-13T10:00:00+08:00", { k: S1, h: "dsh" }),
    ].join("\n") + "\n";
    await writeFile(join(dir, "index", "2026-11-13.ndjson"), text, "utf8");

    const result = await scan();
    const byTrace = new Map(result.rows.map((row) => [row.traceId, row]));
    expect(byTrace.get(T1)?.harness).toBe("codex");
    expect(byTrace.get(T2)?.harness).toBe("dsh");

    const thread = await scanThread({
      dir,
      sessionKey: S1,
      fingerprints: new Set([FP_A]),
      start: START,
      end: END,
      maxDays: 31,
    });
    expect(thread.turns[0]?.harness).toBe("codex");
    expect(thread.turns[1]?.harness).toBe("dsh");
  });

  it("无 h 的旧行 harness 缺省（兼容性）", async () => {
    const result = await scan();
    expect(result.rows.every((row) => row.harness === undefined)).toBe(true);
  });
});

describe("会话聚合", () => {
  it("同用户不同指纹共用会话键合并，缺键的请求独立成行，且不依赖输入顺序", () => {
    const rows: DashcamSessionRow[] = [
      // 故意不按倒序输入，验证 last / firstEpoch / lastEpoch 按真实时间选取
      {
        traceId: T1, fp: FP_A, date: "2026-11-13", sessionKey: S1, startedAtEpoch: 100, model: "gpt-4o-mini",
        usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 50 },
      },
      {
        traceId: T2, fp: FP_B, date: "2026-11-13", sessionKey: S1, startedAtEpoch: 200, model: "gpt-4o",
        usage: { promptTokens: 200, completionTokens: 30, cachedTokens: 60, cacheWriteTokens: 5 },
      },
      { traceId: T3, fp: FP_B, date: "2026-11-13", model: "gemini", startedAtEpoch: 150 },
    ].map((item) => ({
      path: "/v1/chat/completions",
      protocol: "openai-chat" as const,
      status: 200,
      stream: false,
      durationMs: 1,
      firstTokenMs: 1,
      requestBytes: 10,
      responseBytes: 20,
      requestTruncated: false,
      responseTruncated: false,
      clientAborted: false,
      clientEosClosed: false,
      gzip: { request: false, response: false },
      startedAt: "",
      ...item,
    }));

    const groups = groupConversations(rows);
    expect(groups).toHaveLength(2);

    const merged = groups.find((group) => group.sessionKey === S1);
    expect(merged?.requestCount).toBe(2);
    expect(merged?.last.traceId).toBe(T2);
    expect(merged?.last.fp).toBe(FP_B);
    expect(merged?.models.sort()).toEqual(["gpt-4o", "gpt-4o-mini"]);
    expect(merged?.firstEpoch).toBe(100);
    expect(merged?.lastEpoch).toBe(200);
    expect(merged?.usage).toEqual({
      promptTokens: 300,
      completionTokens: 50,
      cachedTokens: 110,
      cacheWriteTokens: 5,
    });
    expect(merged?.usageTurns).toBe(2);

    const single = groups.find((group) => group.sessionKey === undefined);
    expect(single?.requestCount).toBe(1);
    expect(single?.last.fp).toBe(FP_B);
    expect(single?.usage).toBeUndefined();
  });

  it("scanConversations 累加索引 token：覆盖窗口内全部轮次，缺字段保持缺省", async () => {
    const lines = [
      entry(T1, FP_A, "2026-11-13T09:00:00+08:00", { k: S1, pt: 100, ct: 20, cc: 50 }),
      entry(T2, FP_A, "2026-11-13T10:00:00+08:00", { k: S1, s: 503, pt: 200, ct: 30, cc: 60, cw: 5 }),
      entry(T3, FP_A, "2026-11-13T11:00:00+08:00", { pt: 7 }),
    ];
    await writeFile(join(dir, "index", "2026-11-13.ndjson"), lines.join("\n") + "\n", "utf8");
    clearCache();

    const base = {
      dir,
      start: START,
      end: END,
      maxDays: 31,
      fingerprints: new Set([FP_A]),
      knownFingerprints: new Set([FP_A]),
      limit: 10,
    };
    const all = await scanConversations(base);
    const s1 = all.conversations.find((row) => row.sessionKey === S1);
    expect(s1?.usage).toEqual({
      promptTokens: 300,
      completionTokens: 50,
      cachedTokens: 110,
      cacheWriteTokens: 5,
    });
    expect(s1?.usageTurns).toBe(2);
    const single = all.conversations.find((row) => row.sessionKey === undefined);
    expect(single?.usage).toEqual({ promptTokens: 7 });
    expect(single?.usageTurns).toBe(1);

    // 请求级筛选只决定哪些会话入选；累计仍覆盖窗口内完整轮次（与 requestCount 同口径）
    const failed = await scanConversations({ ...base, failedOnly: true });
    const failedS1 = failed.conversations.find((row) => row.sessionKey === S1);
    expect(failedS1?.requestCount).toBe(2);
    expect(failedS1?.matchedCount).toBe(1);
    expect(failedS1?.usage).toEqual(s1?.usage);
    expect(failedS1?.usageTurns).toBe(2);
  });

  it("scanConversations 全量分组后切片，能给出准确的会话总数", async () => {
    const result = await scanConversations({
      dir,
      start: START,
      end: END,
      maxDays: 31,
      fingerprints: new Set([FP_A]),
      knownFingerprints: new Set([FP_A, FP_B]),
      limit: 5,
    });
    expect(result.conversations).toHaveLength(1);
    expect(result.conversations[0]?.requestCount).toBe(2);
    expect(result.conversations[0]?.last.traceId).toBe(T2);
    expect(result.conversations[0]?.matchedCount).toBeUndefined();
    expect(result.conversations[0]?.usage).toBeUndefined();
    expect(result.total).toBe(1);
    expect(result.hasMore).toBe(false);
    expect(result.partial).toBe(false);
  });

  it("多指纹共用同一 sessionKey 时，列表与线程轮次严格一致（1A）", async () => {
    const lines = [
      entry(T1, FP_A, "2026-11-13T09:00:00+08:00", { k: S1 }),
      entry(T2, FP_B, "2026-11-13T10:00:00+08:00", { k: S1 }),
      entry(T3, FP_A, "2026-11-13T11:00:00+08:00", { k: S1 }),
    ];
    await writeFile(join(dir, "index", "2026-11-13.ndjson"), lines.join("\n") + "\n", "utf8");
    clearCache();

    const userFps = new Set([FP_A, FP_B]);
    const list = await scanConversations({
      dir,
      start: START,
      end: END,
      maxDays: 31,
      fingerprints: userFps,
      knownFingerprints: userFps,
      limit: 10,
    });
    const thread = await scanThread({
      dir,
      sessionKey: S1,
      fingerprints: userFps,
      start: START,
      end: END,
      maxDays: 31,
    });

    expect(list.conversations).toHaveLength(1);
    expect(list.conversations[0]?.requestCount).toBe(3);
    expect(list.conversations[0]?.requestCount).toBe(thread.total);
    expect(list.conversations[0]?.last.traceId).toBe(T3);
  });

  it("开启筛选时（2A）：只筛出命中会话，轮次仍等于窗口内完整轮次并记录 matchedCount", async () => {
    // beforeEach 中 S1 有 2 轮：T1（200 非流式）与 T2（503 流式）；再补一条无失败会话 S2 与未聚合成功请求
    const lines = [
      entry(T1, FP_A, "2026-11-13T09:00:00+08:00", { k: S1, s: 200, st: false }),
      entry(T2, FP_A, "2026-11-13T10:00:00+08:00", { k: S1, s: 503, st: true }),
      entry(T3, FP_A, "2026-11-13T10:30:00+08:00", { k: S2, s: 200, st: false }),
      entry(T4, FP_A, "2026-11-13T11:00:00+08:00", { s: 200, st: false }),
    ];
    await writeFile(join(dir, "index", "2026-11-13.ndjson"), lines.join("\n") + "\n", "utf8");
    clearCache();

    const failedList = await scanConversations({
      dir,
      start: START,
      end: END,
      maxDays: 31,
      fingerprints: new Set([FP_A]),
      knownFingerprints: new Set([FP_A]),
      failedOnly: true,
      limit: 10,
    });
    const thread = await scanThread({
      dir,
      sessionKey: S1,
      fingerprints: new Set([FP_A]),
      start: START,
      end: END,
      maxDays: 31,
    });

    expect(failedList.total).toBe(1);
    expect(failedList.conversations[0]?.sessionKey).toBe(S1);
    // 完整轮次 = 2（与线程 total 一致），命中失败轮次 = 1
    expect(failedList.conversations[0]?.requestCount).toBe(thread.total);
    expect(failedList.conversations[0]?.requestCount).toBe(2);
    expect(failedList.conversations[0]?.matchedCount).toBe(1);
    expect(failedList.conversations[0]?.failedCount).toBe(1);
  });

  it("触及分组上限时置 partial，但已入组会话跨天更早轮次仍会累全", async () => {
    const day1Start = Math.floor(Date.parse("2026-11-12T00:00:00+08:00") / 1000);
    // 11-13（较新）：S1 先入组，触及 maxGroups=1；
    // 11-12（更早）：S2 应被挡住并置 partial，但 S1 的 2 条更早轮次仍必须累进 S1
    await writeFile(
      join(dir, "index", "2026-11-13.ndjson"),
      [entry(T3, FP_A, "2026-11-13T10:00:00+08:00", { k: S1 })].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      join(dir, "index", "2026-11-12.ndjson"),
      [
        entry(T1, FP_A, "2026-11-12T09:00:00+08:00", { k: S1 }),
        entry(T2, FP_A, "2026-11-12T10:00:00+08:00", { k: S1 }),
        entry(T4, FP_A, "2026-11-12T11:00:00+08:00", { k: S2 }),
      ].join("\n") + "\n",
      "utf8",
    );
    clearCache();

    const list = await scanConversations({
      dir,
      start: day1Start,
      end: END,
      maxDays: 31,
      fingerprints: new Set([FP_A]),
      knownFingerprints: new Set([FP_A]),
      limit: 10,
      maxGroups: 1,
    });
    const thread = await scanThread({
      dir,
      sessionKey: S1,
      fingerprints: new Set([FP_A]),
      start: day1Start,
      end: END,
      maxDays: 31,
    });

    expect(list.partial).toBe(true);
    expect(list.total).toBe(1);
    expect(list.conversations[0]?.sessionKey).toBe(S1);
    expect(list.conversations[0]?.requestCount).toBe(3);
    expect(list.conversations[0]?.requestCount).toBe(thread.total);
  });

  it("开启筛选触顶时优先淘汰零命中组：腾位成功则不置 partial", async () => {
    // 索引日期倒序扫描、同日内按行序消费：S2（零命中）先入组，S1 入组后触顶，
    // S3 到来时淘汰 S2 腾位 —— S1/S3 都在且不置 partial。
    const S3 = "0123456789abcde0";
    await writeFile(
      join(dir, "index", "2026-11-13.ndjson"),
      [
        entry(T4, FP_A, "2026-11-13T08:00:00+08:00", { k: S2 }),
        entry(T1, FP_A, "2026-11-13T09:00:00+08:00", { k: S1, s: 503 }),
        entry(T2, FP_A, "2026-11-13T10:00:00+08:00", { k: S1, s: 503 }),
        entry(T3, FP_A, "2026-11-13T11:00:00+08:00", { k: S3, s: 503 }),
      ].join("\n") + "\n",
      "utf8",
    );
    clearCache();

    const list = await scanConversations({
      dir,
      start: START,
      end: END,
      maxDays: 31,
      fingerprints: new Set([FP_A]),
      knownFingerprints: new Set([FP_A]),
      limit: 10,
      maxGroups: 2,
      failedOnly: true,
    });

    // S2 被淘汰（零命中本就不进结果），S1/S3 都在且未误报 partial
    expect(list.partial).toBe(false);
    expect(list.total).toBe(2);
    expect(list.conversations.map((row) => row.sessionKey).sort()).toEqual([S1, S3].sort());
    const s1 = list.conversations.find((row) => row.sessionKey === S1);
    expect(s1?.requestCount).toBe(2);
    expect(s1?.matchedCount).toBe(2);
  });

  it("大文件走流式预筛路径时，结果与缓存路径完全一致（含坏行、半行与未知指纹）", async () => {
    const unknownFp = "cccccccccccc";
    const lines = [
      entry(T1, FP_A, "2026-11-13T09:00:00+08:00", { k: S1 }),
      entry(T2, FP_A, "2026-11-13T10:00:00+08:00", { k: S1, s: 503 }),
      entry(T3, FP_B, "2026-11-13T11:00:00+08:00", { k: S2 }),
      entry(T4, unknownFp, "2026-11-13T11:30:00+08:00", { k: S2 }),
      "{broken json",
      // 末尾不带换行的半行应丢弃
      '{"t":"33333333333333333333333333333333","u":"' + FP_A + '","d":"2026-11-13T12:00:00+08:00"',
    ];
    await writeFile(join(dir, "index", "2026-11-13.ndjson"), lines.join("\n"), "utf8");
    clearCache();

    const streamedList = await scanConversations({
      dir,
      start: START,
      end: END,
      maxDays: 31,
      fingerprints: new Set([FP_A]),
      knownFingerprints: new Set([FP_A, FP_B]),
      limit: 10,
      streamThresholdBytes: 0,
    });
    const streamedThread = await scanThread({
      dir,
      sessionKey: S1,
      fingerprints: new Set([FP_A]),
      start: START,
      end: END,
      maxDays: 31,
      streamThresholdBytes: 0,
    });

    expect(streamedList.conversations).toHaveLength(1);
    expect(streamedList.conversations[0]?.requestCount).toBe(2);
    expect(streamedList.conversations[0]?.requestCount).toBe(streamedThread.total);
    expect(streamedList.unmatched).toBe(1);
    expect(streamedThread.turns.map((turn) => turn.traceId)).toEqual([T1, T2]);
  });

  it("scanThread before 游标分页：页间不重不漏，游标可推进到 hasOlder=false", async () => {
    // 205 轮 > MAX_THREAD_TURNS(200)：首屏保留最近 200 轮，向前翻页取到更早 5 轮
    const totalTurns = 205;
    const lines: string[] = [];
    for (let i = 0; i < totalTurns; i += 1) {
      const trace = String(i + 1).padStart(32, "0");
      const minute = String(Math.floor(i / 60)).padStart(2, "0");
      const second = String(i % 60).padStart(2, "0");
      lines.push(entry(trace, FP_A, `2026-11-13T09:${minute}:${second}+08:00`, { k: S1 }));
    }
    await writeFile(join(dir, "index", "2026-11-13.ndjson"), lines.join("\n") + "\n", "utf8");
    clearCache();

    const base = {
      dir,
      sessionKey: S1,
      fingerprints: new Set([FP_A]),
      start: START,
      end: END,
      maxDays: 31,
    };
    const page1 = await scanThread(base);
    expect(page1.total).toBe(totalTurns);
    expect(page1.turns).toHaveLength(200);
    expect(page1.truncated).toBe(true);
    expect(page1.hasOlder).toBe(true);
    expect(page1.rangeStart).toBe(6);
    expect(page1.rangeEnd).toBe(totalTurns);
    expect(page1.nextCursor).toBeDefined();

    const cursor = parseThreadCursor(page1.nextCursor ?? null);
    expect(cursor).toBeDefined();
    const page2 = await scanThread({ ...base, before: cursor });
    expect(page2.total).toBe(totalTurns);
    expect(page2.turns).toHaveLength(5);
    expect(page2.hasOlder).toBe(false);
    expect(page2.rangeStart).toBe(1);
    expect(page2.rangeEnd).toBe(5);

    // 两页拼起来恰好覆盖全序号 1..205：不重不漏
    const merged = [...page1.turns, ...page2.turns];
    expect(merged.map((turn) => turn.index).sort((a, b) => a - b)).toEqual(
      Array.from({ length: totalTurns }, (_, i) => i + 1),
    );
    expect(new Set(merged.map((turn) => `${turn.date}:${turn.traceId}`)).size).toBe(totalTurns);
    // 首屏最早已加载到全局第 6 轮，翻页后接上第 5 轮
    expect(page1.turns[0]?.index).toBe(6);
    expect(page2.turns.at(-1)?.index).toBe(5);
  });

  it("scanConversations 用 offset 翻页：第二页为空而不是重复第一页", async () => {
    const first = await scanConversations({
      dir,
      start: START,
      end: END,
      maxDays: 31,
      fingerprints: new Set([FP_A]),
      knownFingerprints: new Set([FP_A, FP_B]),
      limit: 1,
    });
    expect(first.conversations).toHaveLength(1);
    expect(first.hasMore).toBe(false);

    const second = await scanConversations({
      dir,
      start: START,
      end: END,
      maxDays: 31,
      fingerprints: new Set([FP_A]),
      knownFingerprints: new Set([FP_A, FP_B]),
      limit: 1,
      offset: 1,
    });
    expect(second.conversations).toHaveLength(0);
    expect(second.total).toBe(1);
  });
});

describe("scanThread", () => {
  // 必须是函数：`dir` 由 beforeEach 每次重建，describe 体里取值会拿到空串
  const base = () => ({
    dir,
    sessionKey: S1,
    fingerprints: new Set([FP_A]),
    start: START,
    end: END,
    maxDays: 31,
  });

  it("按时间升序返回，并串上上一轮定位", async () => {
    const thread = await scanThread(base());
    expect(thread.turns.map((turn) => turn.traceId)).toEqual([T1, T2]);
    expect(thread.turns[0]?.prev).toBeNull();
    expect(thread.turns[1]?.prev).toEqual({ traceId: T1, date: "2026-11-13" });
    expect(thread.turns[1]?.index).toBe(2);
    expect(thread.total).toBe(2);
    expect(thread.truncated).toBe(false);
    expect(thread.fingerprints).toEqual([FP_A]);
  });

  it("超过单页上限时用全局序号与游标向前分页", async () => {
    const trace = (i: number): string => i.toString(16).padStart(32, "0");
    const at = (i: number): number => Date.parse("2026-11-13T00:00:00+08:00") + i * 1000;
    const lines = Array.from({ length: 205 }, (_, i) =>
      entry(trace(i), FP_A, new Date(at(i)).toISOString(), { k: S1 }),
    );
    await writeFile(join(dir, "index", "2026-11-13.ndjson"), lines.join("\n") + "\n", "utf8");

    const first = await scanThread(base());
    expect(first.total).toBe(205);
    expect(first.turns).toHaveLength(200);
    expect(first.rangeStart).toBe(6);
    expect(first.rangeEnd).toBe(205);
    expect(first.turns[0]?.index).toBe(6);
    expect(first.turns.at(-1)?.index).toBe(205);
    expect(first.turns[0]?.prev).toEqual({ traceId: trace(4), date: "2026-11-13" });
    expect(first.hasOlder).toBe(true);
    expect(first.truncated).toBe(true);
    expect(first.nextCursor).toBe(`${at(5)}:${trace(5)}`);

    const second = await scanThread({
      ...base(),
      before: { at: at(5), traceId: trace(5) },
    });
    expect(second.total).toBe(205);
    expect(second.turns.map((turn) => turn.index)).toEqual([1, 2, 3, 4, 5]);
    expect(second.hasOlder).toBe(false);
    expect(second.truncated).toBe(false);
    expect(second.turns.at(-1)?.prev).toEqual({ traceId: trace(3), date: "2026-11-13" });
  });

  it("会话键必须配合指纹，否则读不到别人的会话", async () => {
    const thread = await scanThread({ ...base(), fingerprints: new Set([FP_B]) });
    expect(thread.turns).toEqual([]);
  });

  it("非法会话键直接拒绝", async () => {
    await expect(scanThread({ ...base(), sessionKey: "NOT-A-KEY" })).rejects.toThrow();
  });
});

describe("parseIndexLine 段式打包字段（D-P5）", () => {
  it("带 seg/off/ln 的行走段路径", () => {
    const parsed = parseIndexLine(
      entry(T1, FP_A, "2026-11-13T09:00:00+08:00", {
        seg: "seg-09-00.pack",
        off: 0,
        ln: 314,
      }),
    );
    expect(parsed?.seg).toBe("seg-09-00.pack");
    expect(parsed?.off).toBe(0);
    expect(parsed?.ln).toBe(314);
  });

  it("off 缺省视为 0（段内首条被采集端 omitempty 略去）", () => {
    const parsed = parseIndexLine(
      entry(T1, FP_A, "2026-11-13T09:00:00+08:00", { seg: "seg-09-00.pack", ln: 100 }),
    );
    expect(parsed?.seg).toBe("seg-09-00.pack");
    expect(parsed?.off).toBe(0);
  });

  it("seg 名不合法的行按旧布局回退（不携带段字段）", () => {
    const parsed = parseIndexLine(
      entry(T1, FP_A, "2026-11-13T09:00:00+08:00", { seg: "../evil.pack", off: 1, ln: 2 }),
    );
    expect(parsed?.seg).toBeUndefined();
    expect(parsed?.off).toBeUndefined();
    expect(parsed?.ln).toBeUndefined();
  });

  it("无 seg 的旧行不携带段字段", () => {
    const parsed = parseIndexLine(entry(T1, FP_A, "2026-11-13T09:00:00+08:00"));
    expect(parsed?.seg).toBeUndefined();
    expect(parsed?.off).toBeUndefined();
  });
});
