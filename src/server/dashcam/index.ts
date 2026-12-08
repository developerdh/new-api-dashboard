/**
 * 索引读取与列表扫描（`index/<date>.ndjson`）。
 *
 * 只读索引、不打开任何 blob：列表页的成本是「按天顺序扫描一个约 1.1 MB 的文件」。
 *
 * 韧性设计：
 * - 单行容错：坏行只计数，不影响其余行（`O_APPEND` 追加，进程崩溃可能留半行）；
 * - 末尾半行：文件不以 `\n` 结尾时丢弃最后一段（正在写入中）；
 * - 早停：命中 `limit + 1` 条即停，避免把整月索引读完；
 * - cursor 而非 offset：索引按天追加，offset 会因新数据漂移。
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";

import { getCache } from "@/server/cache";

import { detectProtocol } from "./normalize";
import type { ThreadCursor } from "./query";
import {
  DASHCAM_DATE_PATTERN,
  DashcamQueryError,
  FINGERPRINT_PATTERN,
  PACK_SEG_PATTERN,
  TRACE_PATTERN,
  dashcamIndexPath,
  listIndexDates,
} from "./paths";
import type {
  DashcamConversationRow,
  DashcamIndexEntry,
  DashcamSegRef,
  DashcamSessionRow,
  DashcamThreadTurn,
  DashcamUsage,
} from "./types";

/** 单日索引缓存上限：超过则不缓存，避免大日文件把进程内 LRU 撑爆。 */
export const DEFAULT_INDEX_CACHE_MAX_ENTRIES = 20_000;
/** 单次请求最多扫描的索引行数（按请求明细扫描用，正常一天约 5.6k 行）。 */
export const MAX_SCAN_ENTRIES = 200_000;
/**
 * 聚合扫描的分组数上限（防海量无 `sessionKey` 的未聚合请求撑爆内存）。
 * 有 `sessionKey` 的长会话在 Map 里永远只占 1 条：即使某会话有数万轮也不会被截断，
 * 达到上限后不再新建更早的分组（置 `partial`），但已建组会话的更早轮次仍会继续累全。
 */
export const MAX_CONVERSATION_GROUPS = 20_000;
/** 聚合结果缓存条目上限：组数超过该值不落 LRU，避免 `sizeOf` 对超大结果做 JSON.stringify。 */
export const CONVERSATION_CACHE_MAX_GROUPS = 2_000;
/** 单日索引超过该体积时改走分块流式扫描 + 指纹预筛，避免整文件读入内存。 */
export const STREAM_INDEX_FILE_THRESHOLD_BYTES = 5 * 1024 * 1024;
/** 单条线程最多返回的轮次数（每页上限，通过 `before` 游标向前翻页）。 */
export const MAX_THREAD_TURNS = 200;
/** 会话键哈希：16 位小写十六进制（采集侧 `sha256(key)[:16]`） */
const SESSION_KEY_PATTERN = /^[0-9a-f]{16}$/;
/**
 * 索引 `h` 字段（客户端 harness 名）：采集端固定词表 dsh / codex / claude-code /
 * opencode，读取侧宽松校验——供应商演进加词时不要求看板同步发版（08-design §7）。
 */
const HARNESS_PATTERN = /^[a-z0-9-]{1,32}$/;
/** 流式扫描预筛：在整行 JSON.parse 之前快速提取调用方指纹（合法指纹不含转义字符）。 */
const FAST_FP_PATTERN = /"u"\s*:\s*"([^"\\]+)"/;
/** 索引解析结果缓存 TTL 下限/上限（毫秒）。 */
const MIN_CACHE_TTL_MS = 1_000;
const MAX_CACHE_TTL_MS = 300_000;

export interface ReadIndexResult {
  entries: DashcamIndexEntry[];
  /** 解析失败的行数 */
  badLines: number;
  /** 是否丢弃了未写完的末尾半行 */
  partialTail: boolean;
  /** 文件是否存在（日目录缺失属正常情况） */
  exists: boolean;
}

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

export function dashcamCacheTtlMs(): number {
  return envInt("DASHCAM_CACHE_TTL_MS", 30_000, MIN_CACHE_TTL_MS, MAX_CACHE_TTL_MS);
}

export function dashcamIndexCacheMaxEntries(): number {
  return envInt(
    "DASHCAM_INDEX_CACHE_MAX_ENTRIES",
    DEFAULT_INDEX_CACHE_MAX_ENTRIES,
    0,
    1_000_000,
  );
}

function toInt(value: unknown, fallback = 0): number {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

/** 索引可选整数字段：缺失 / 非法 / 非正数都视为缺省（采集端零值不落盘）。 */
function optionalPositiveInt(value: unknown): number | undefined {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
  return Math.trunc(numeric);
}

/** 段定位字段（off 允许 0，段内首条）：缺失 / 非法 / 负数都视为缺省。 */
function optionalNonNegativeInt(value: unknown): number | undefined {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return undefined;
  return Math.trunc(numeric);
}

/**
 * 索引条目 → usage。采集端（dashcam/usage.go）落盘时已提取，是**唯一权威来源**；
 * 返回 undefined 表示索引没有该字段（旧数据），调用方才走读时水合兜底。
 */
export function usageOfIndexEntry(entry: DashcamIndexEntry): DashcamUsage | undefined {
  if (
    entry.pt === undefined &&
    entry.ct === undefined &&
    entry.cc === undefined &&
    entry.cw === undefined
  ) {
    return undefined;
  }
  return {
    ...(entry.pt === undefined ? {} : { promptTokens: entry.pt }),
    ...(entry.ct === undefined ? {} : { completionTokens: entry.ct }),
    ...(entry.cc === undefined ? {} : { cachedTokens: entry.cc }),
    ...(entry.cw === undefined ? {} : { cacheWriteTokens: entry.cw }),
  };
}

/**
 * 把一轮 usage 累加到会话行。字段缺失不写 0（「未知」与「真实为 0」分开）；
 * 返回是否有任意字段，便于记录累计覆盖的轮次数。
 */
export function accumulateConversationUsage(
  row: DashcamConversationRow,
  part: DashcamUsage | undefined,
): boolean {
  if (part === undefined) return false;
  const usage = row.usage ?? {};
  let counted = false;
  if (part.promptTokens !== undefined) {
    usage.promptTokens = (usage.promptTokens ?? 0) + part.promptTokens;
    counted = true;
  }
  if (part.completionTokens !== undefined) {
    usage.completionTokens = (usage.completionTokens ?? 0) + part.completionTokens;
    counted = true;
  }
  if (part.cachedTokens !== undefined) {
    usage.cachedTokens = (usage.cachedTokens ?? 0) + part.cachedTokens;
    counted = true;
  }
  if (part.cacheWriteTokens !== undefined) {
    usage.cacheWriteTokens = (usage.cacheWriteTokens ?? 0) + part.cacheWriteTokens;
    counted = true;
  }
  if (!counted) return false;
  row.usage = usage;
  row.usageTurns = (row.usageTurns ?? 0) + 1;
  return true;
}

function toText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * 行 → 索引条目。字段缺失/类型异常的行直接丢弃（返回 null），
 * 因为一条坏行不值得让整个列表 500。
 */
export function parseIndexLine(line: string): DashcamIndexEntry | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const trace = toText(record.t);
  const fp = toText(record.u);
  const startedAt = toText(record.d);
  const sessionKey = toText(record.k);
  const harness = toText(record.h);
  if (!TRACE_PATTERN.test(trace)) return null;
  if (!FINGERPRINT_PATTERN.test(fp)) return null;
  if (startedAt === "" || Number.isNaN(Date.parse(startedAt))) return null;

  // 段式打包（D-P5）：seg 名合法才走段路径；off 缺省 0（段内首条被采集端 omitempty 略去）。
  // seg 缺失 / 名字非法 → 按旧的两文件布局回退；off 存在但非法同样回退——
  // 否则会从段首读到段内第一条（别人的）记录，在错误 trace 名下展示串台内容。
  const seg = toText(record.seg);
  const off = optionalNonNegativeInt(record.off);
  const packed = PACK_SEG_PATTERN.test(seg) && (record.off === undefined || off !== undefined);

  return {
    t: trace,
    u: fp,
    d: startedAt,
    p: toText(record.p),
    m: toText(record.m),
    s: toInt(record.s),
    st: record.st === true,
    ms: toInt(record.ms),
    ft: toInt(record.ft),
    rq: toInt(record.rq),
    rs: toInt(record.rs),
    qz: record.qz === true,
    rz: record.rz === true,
    tr: toInt(record.tr),
    ...(toText(record.e) === "" ? {} : { e: toText(record.e) }),
    ...(toText(record.ip) === "" ? {} : { ip: toText(record.ip) }),
    ...(SESSION_KEY_PATTERN.test(sessionKey) ? { k: sessionKey } : {}),
    ...(HARNESS_PATTERN.test(harness) ? { h: harness } : {}),
    ...(optionalPositiveInt(record.pt) === undefined ? {} : { pt: optionalPositiveInt(record.pt) }),
    ...(optionalPositiveInt(record.ct) === undefined ? {} : { ct: optionalPositiveInt(record.ct) }),
    ...(optionalPositiveInt(record.cc) === undefined ? {} : { cc: optionalPositiveInt(record.cc) }),
    ...(optionalPositiveInt(record.cw) === undefined ? {} : { cw: optionalPositiveInt(record.cw) }),
    ...(packed ? { seg, off: off ?? 0 } : {}),
    ...(packed && optionalNonNegativeInt(record.ln) !== undefined
      ? { ln: optionalNonNegativeInt(record.ln) }
      : {}),
  };
}

/** 解析整份 NDJSON；末尾半行丢弃并标记，坏行计数。 */
export function parseIndexText(text: string): Omit<ReadIndexResult, "exists"> {
  const entries: DashcamIndexEntry[] = [];
  let badLines = 0;
  let partialTail = false;

  const chunks = text.split("\n");
  const lastChunk = chunks.pop() ?? "";
  if (lastChunk !== "") partialTail = true; // 未以换行结尾 → 正在写入，丢弃

  for (const chunk of chunks) {
    const line = chunk.trim();
    if (line === "") continue;
    const entry = parseIndexLine(line);
    if (entry === null) {
      badLines += 1;
      continue;
    }
    entries.push(entry);
  }

  return { entries, badLines, partialTail };
}

/** 读某天的索引（带进程内短 TTL 缓存；文件不存在返回空结果而不报错）。 */
export async function readIndexDay(dir: string, date: string): Promise<ReadIndexResult> {
  if (!DASHCAM_DATE_PATTERN.test(date)) throw new DashcamQueryError("非法索引日期");
  const cache = getCache();
  // key 里带 dir：同一进程内切换 DASHCAM_DIR（测试、灰度副本）不会互相串数据
  const cacheKey = `dashcam:index:${dir}:${date}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached as ReadIndexResult;

  let text: string;
  try {
    text = await readFile(dashcamIndexPath(dir, date), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      const empty: ReadIndexResult = {
        entries: [],
        badLines: 0,
        partialTail: false,
        exists: false,
      };
      cache.set(cacheKey, empty, { ttl: dashcamCacheTtlMs() });
      return empty;
    }
    throw error;
  }

  const result: ReadIndexResult = { ...parseIndexText(text), exists: true };
  if (result.entries.length <= dashcamIndexCacheMaxEntries()) {
    cache.set(cacheKey, result, { ttl: dashcamCacheTtlMs() });
  }
  return result;
}

/**
 * 分块流式按行读取单日 NDJSON：仅回调以 `\n` 结尾的完整非空行，
 * 末尾无换行的半行与 `parseIndexText` 同口径丢弃（文件正在追加中）。
 * 文件不存在返回 false。
 */
async function forEachIndexLine(
  filePath: string,
  onLine: (line: string) => void,
): Promise<boolean> {
  const stream = createReadStream(filePath, { encoding: "utf8", highWaterMark: 64 * 1024 });
  let remainder = "";
  try {
    for await (const chunk of stream) {
      const text = remainder + (chunk as string);
      let start = 0;
      let nl = text.indexOf("\n", start);
      while (nl !== -1) {
        const line = text.slice(start, nl).trim();
        if (line !== "") onLine(line);
        start = nl + 1;
        nl = text.indexOf("\n", start);
      }
      remainder = text.slice(start);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * 访问单日索引：
 * - 命中内存缓存或文件体积 ≤ 阈值 → 走 `readIndexDay` 共享 30s 日缓存；
 * - 超大日文件 → 走 64KB 流式逐行回调 `onRawLine`，由调用方做指纹/会话键预筛，
 *   避免整文件驻留内存与对其他用户行做无谓 `JSON.parse`。
 */
async function visitIndexDay(
  dir: string,
  date: string,
  options: {
    streamThresholdBytes?: number;
    onEntry: (entry: DashcamIndexEntry) => void;
    onRawLine: (line: string) => void;
  },
): Promise<boolean> {
  if (!DASHCAM_DATE_PATTERN.test(date)) throw new DashcamQueryError("非法索引日期");
  const cache = getCache();
  const cacheKey = `dashcam:index:${dir}:${date}`;
  const cached = cache.get(cacheKey) as ReadIndexResult | undefined;
  if (cached !== undefined) {
    if (!cached.exists) return false;
    for (const entry of cached.entries) options.onEntry(entry);
    return true;
  }

  const filePath = dashcamIndexPath(dir, date);
  const threshold = options.streamThresholdBytes ?? STREAM_INDEX_FILE_THRESHOLD_BYTES;
  let fileSize: number;
  try {
    fileSize = (await stat(filePath)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      cache.set(
        cacheKey,
        { entries: [], badLines: 0, partialTail: false, exists: false } satisfies ReadIndexResult,
        { ttl: dashcamCacheTtlMs() },
      );
      return false;
    }
    throw error;
  }

  if (fileSize <= threshold) {
    const day = await readIndexDay(dir, date);
    if (!day.exists) return false;
    for (const entry of day.entries) options.onEntry(entry);
    return true;
  }

  return forEachIndexLine(filePath, options.onRawLine);
}

/* ------------------------------------------------------------------ */
/* cursor                                                              */
/* ------------------------------------------------------------------ */

export interface DashcamCursor {
  /** 毫秒时间戳（索引 `d` 为 RFC3339Nano，秒级会把同一秒的多条压成并列） */
  at: number;
  trace: string;
  fp: string;
}

/** cursor：`base64url(JSON)`，不需要客户端理解。 */
export function encodeCursor(cursor: DashcamCursor): string {
  return Buffer.from(
    JSON.stringify({ a: cursor.at, t: cursor.trace, u: cursor.fp }),
    "utf8",
  ).toString("base64url");
}

export function decodeCursor(raw: string): DashcamCursor {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new DashcamQueryError("游标不合法", [{ path: "cursor", message: "无法解析游标" }]);
  }
  if (typeof value !== "object" || value === null) {
    throw new DashcamQueryError("游标不合法", [{ path: "cursor", message: "无法解析游标" }]);
  }
  const record = value as Record<string, unknown>;
  const at = toInt(record.a, -1);
  const trace = toText(record.t);
  const fp = toText(record.u);
  if (at < 0 || !TRACE_PATTERN.test(trace) || !FINGERPRINT_PATTERN.test(fp)) {
    throw new DashcamQueryError("游标不合法", [{ path: "cursor", message: "游标字段非法" }]);
  }
  return { at, trace, fp };
}

function isAfterCursor(at: number, trace: string, fp: string, cursor: DashcamCursor): boolean {
  if (at !== cursor.at) return at < cursor.at;
  if (trace !== cursor.trace) return trace > cursor.trace;
  return fp > cursor.fp;
}

/* ------------------------------------------------------------------ */
/* 扫描                                                                */
/* ------------------------------------------------------------------ */

export function entryEpochMillis(entry: DashcamIndexEntry): number {
  const parsed = Date.parse(entry.d);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function entryEpochSeconds(entry: DashcamIndexEntry): number {
  return Math.floor(entryEpochMillis(entry) / 1000);
}

export function toSessionRow(entry: DashcamIndexEntry, date: string): DashcamSessionRow {
  return {
    traceId: entry.t,
    fp: entry.u,
    date,
    startedAt: entry.d,
    startedAtEpoch: entryEpochSeconds(entry),
    path: entry.p,
    protocol: detectProtocol(entry.p),
    model: entry.m,
    status: entry.s,
    stream: entry.st,
    durationMs: entry.ms,
    firstTokenMs: entry.ft,
    requestBytes: entry.rq,
    responseBytes: entry.rs,
    requestTruncated: (entry.tr & 1) === 1,
    responseTruncated: (entry.tr & 2) === 2,
    clientAborted: (entry.tr & 4) === 4,
    clientEosClosed: (entry.tr & 8) === 8,
    gzip: { request: entry.qz, response: entry.rz },
    ...(usageOfIndexEntry(entry) === undefined ? {} : { usage: usageOfIndexEntry(entry) }),
    ...(segRefOf(entry) === undefined ? {} : { seg: segRefOf(entry) }),
    ...(entry.e === undefined ? {} : { error: entry.e }),
    ...(entry.ip === undefined ? {} : { ip: entry.ip }),
    ...(entry.k === undefined ? {} : { sessionKey: entry.k }),
    ...(entry.h === undefined ? {} : { harness: entry.h }),
  };
}

/** 索引 → 段定位（usage 水合兜底读正文用）；旧布局行（无 seg）返回 undefined。 */
function segRefOf(entry: DashcamIndexEntry): DashcamSegRef | undefined {
  if (entry.seg === undefined) return undefined;
  return {
    name: entry.seg,
    off: entry.off ?? 0,
    ...(entry.ln === undefined ? {} : { ln: entry.ln }),
  };
}

export interface ScanInput {
  dir: string;
  start: number;
  end: number;
  maxDays: number;
  /** 该用户的指纹集合（命中即归属） */
  fingerprints: ReadonlySet<string>;
  /** 全部可归属指纹（用于统计"无法归属"的条数） */
  knownFingerprints: ReadonlySet<string>;
  model?: string;
  status?: number;
  failedOnly?: boolean;
  stream?: boolean;
  /** 只取某个会话键下的请求（线程详情用） */
  sessionKey?: string;
  limit: number;
  /** 跳过前 N 条命中行（翻页用；与 cursor 二选一，给了 cursor 时忽略） */
  offset?: number;
  cursor?: DashcamCursor;
}

export interface ScanResult {
  rows: DashcamSessionRow[];
  nextCursor: string | null;
  scannedDates: string[];
  /** 已扫描日期内、指纹无法归属任何用户的条数（不受分页早停影响） */
  unmatched: number;
  /** 是否还有更多（命中 limit+1、或触达扫描上限） */
  hasMore: boolean;
  /** 已跳过的命中行数（offset 翻页回显；无 offset 时为 0） */
  skipped: number;
}

function compareDesc(
  a: { entry: DashcamIndexEntry; at: number },
  b: { entry: DashcamIndexEntry; at: number },
): number {
  if (a.at !== b.at) return b.at - a.at;
  if (a.entry.t !== b.entry.t) return a.entry.t < b.entry.t ? -1 : 1;
  if (a.entry.u !== b.entry.u) return a.entry.u < b.entry.u ? -1 : 1;
  return 0;
}

function matchesFilters(entry: DashcamIndexEntry, input: ScanInput): boolean {
  if (input.sessionKey !== undefined && entry.k !== input.sessionKey) return false;
  if (input.model !== undefined && entry.m !== input.model) return false;
  if (input.status !== undefined && entry.s !== input.status) return false;
  if (input.failedOnly === true && entry.s < 400) return false;
  if (input.stream !== undefined && entry.st !== input.stream) return false;
  return true;
}

/**
 * 跨日扫描：日期倒序、日内按 `d` 倒序 + `t` 升序。
 *
 * 翻页两种入口：
 * - `offset`（界面翻页，主用）：跳过前 N 条命中行；
 * - `cursor`（兼容保留）：按毫秒时间戳 + trace + 指纹定位，避免新写入导致漂移。
 *
 * 返回 `limit + 1` 条用于判断"是否还有更多"，实际返回 `limit` 条。
 */
export async function scanSessions(input: ScanInput): Promise<ScanResult> {
  const dates = listIndexDates(input.start, input.end, input.maxDays);
  const rows: DashcamSessionRow[] = [];
  const scannedDates: string[] = [];
  let unmatched = 0;
  let scanned = 0;
  let skipped = 0;
  let hitScanCap = false;
  const offset = input.offset ?? 0;

  outer: for (const date of dates) {
    const day = await readIndexDay(input.dir, date);
    if (!day.exists) continue;
    scannedDates.push(date);

    const ordered = day.entries
      .map((entry) => ({ entry, at: entryEpochMillis(entry) }))
      .filter(({ at }) => at >= input.start * 1000 && at < input.end * 1000)
      .sort(compareDesc);

    // 整日统计"无法归属"的条数：不受分页早停影响，避免小页时永远显示 0
    for (const { entry } of ordered) {
      if (!input.knownFingerprints.has(entry.u)) unmatched += 1;
    }

    for (const { entry, at } of ordered) {
      scanned += 1;
      if (scanned > MAX_SCAN_ENTRIES) {
        hitScanCap = true;
        break outer;
      }
      if (!input.fingerprints.has(entry.u)) continue;
      if (!matchesFilters(entry, input)) continue;
      if (input.cursor !== undefined && !isAfterCursor(at, entry.t, entry.u, input.cursor)) {
        continue;
      }
      if (skipped < offset) {
        skipped += 1;
        continue;
      }
      rows.push(toSessionRow(entry, date));
      if (rows.length > input.limit) break outer;
    }
  }

  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  const hasMore = rows.length > input.limit || hitScanCap;
  const nextCursor =
    hasMore && last !== undefined
      ? encodeCursor({ at: Date.parse(last.startedAt), trace: last.traceId, fp: last.fp })
      : null;

  return { rows: page, nextCursor, scannedDates, unmatched, hasMore, skipped };
}

/* ------------------------------------------------------------------ */
/* 会话聚合                                                            */
/* ------------------------------------------------------------------ */

/** 比较两条请求谁更新：时间大者更新，同毫秒按 trace 升序（与 `compareDesc` 一致）。 */
function isNewerRequest(
  at: number,
  traceId: string,
  curAt: number,
  curTraceId: string,
): boolean {
  if (at !== curAt) return at > curAt;
  return traceId < curTraceId;
}

/**
 * 请求行 → 会话行（纯函数，单测与通用转换用）。
 * 同一用户下按 `sessionKey` 合并（跨 API Key 不拆分）；没有会话键的请求各自成行。
 */
export function groupConversations(rows: DashcamSessionRow[]): DashcamConversationRow[] {
  const groups = new Map<string, {
    row: DashcamConversationRow;
    models: Set<string>;
    lastAt: number;
  }>();

  for (const item of rows) {
    const key =
      item.sessionKey === undefined
        ? `req:${item.date}:${item.traceId}:${item.fp}`
        : `sess:${item.sessionKey}`;
    const at = item.startedAt === "" ? item.startedAtEpoch * 1000 : Date.parse(item.startedAt) || item.startedAtEpoch * 1000;
    const existing = groups.get(key);
    if (existing === undefined) {
      const row: DashcamConversationRow = {
        ...(item.sessionKey === undefined ? {} : { sessionKey: item.sessionKey }),
        firstEpoch: item.startedAtEpoch,
        lastEpoch: item.startedAtEpoch,
        requestCount: 1,
        models: [],
        failedCount: item.status >= 400 ? 1 : 0,
        truncatedCount: (item.requestTruncated ? 1 : 0) + (item.responseTruncated ? 1 : 0),
        totalRequestBytes: item.requestBytes,
        totalResponseBytes: item.responseBytes,
        last: item,
      };
      accumulateConversationUsage(row, item.usage);
      groups.set(key, {
        models: new Set(item.model === "" ? [] : [item.model]),
        lastAt: at,
        row,
      });
      continue;
    }

    const group = existing.row;
    accumulateConversationUsage(group, item.usage);
    group.requestCount += 1;
    group.totalRequestBytes += item.requestBytes;
    group.totalResponseBytes += item.responseBytes;
    if (item.status >= 400) group.failedCount += 1;
    if (item.requestTruncated) group.truncatedCount += 1;
    if (item.responseTruncated) group.truncatedCount += 1;
    if (item.model !== "") existing.models.add(item.model);
    if (item.startedAtEpoch < group.firstEpoch) group.firstEpoch = item.startedAtEpoch;
    if (isNewerRequest(at, item.traceId, existing.lastAt, group.last.traceId)) {
      existing.lastAt = at;
      group.lastEpoch = item.startedAtEpoch;
      group.last = item;
    }
  }

  return [...groups.values()]
    .map((entry) => ({ ...entry.row, models: [...entry.models] }))
    .sort(
      (a, b) =>
        (b.lastEpoch - a.lastEpoch) ||
        (a.last.traceId < b.last.traceId ? -1 : a.last.traceId > b.last.traceId ? 1 : 0),
    );
}

export interface ConversationScanInput extends ScanInput {
  /** 分组上限覆盖（默认 `MAX_CONVERSATION_GROUPS`，仅单测可调小验证兜底路径） */
  maxGroups?: number;
  /** 单日流式读取阈值覆盖（默认 `STREAM_INDEX_FILE_THRESHOLD_BYTES`，仅单测验证流式路径） */
  streamThresholdBytes?: number;
}

export interface ConversationScanResult {
  conversations: DashcamConversationRow[];
  /** 扫描范围内分组后的会话总数（与分页无关） */
  total: number;
  /**
   * 是否因分组数上限只覆盖了部分会话。
   * true 表示 `total` 偏小（但已展示出来的会话仍会继续累全其更早轮次）。
   */
  partial: boolean;
  scannedDates: string[];
  unmatched: number;
  hasMore: boolean;
}

interface CachedConversationGroups {
  groups: DashcamConversationRow[];
  partial: boolean;
  scannedDates: string[];
  unmatched: number;
}

function hashFingerprints(set: ReadonlySet<string>): string {
  const sorted = [...set].sort().join(",");
  return createHash("sha256").update(sorted).digest("hex").slice(0, 16);
}

function conversationCacheKey(input: ConversationScanInput, maxGroups: number): string {
  const fpHash = hashFingerprints(input.fingerprints);
  const knownHash = hashFingerprints(input.knownFingerprints);
  const filters = [
    input.sessionKey ?? "",
    input.model ?? "",
    input.status === undefined ? "" : String(input.status),
    input.failedOnly === true ? "1" : "0",
    input.stream === undefined ? "" : input.stream ? "1" : "0",
  ].join("|");
  return `dashcam:conv:${input.dir}:${input.start}:${input.end}:${input.maxDays}:${fpHash}:${knownHash}:${filters}:${maxGroups}`;
}

/**
 * 按会话聚合的分页：**按天流式原地聚合、再按 offset 切片**。
 *
 * 与早期的「调 scanSessions 攒 10,000 条请求再分组」相比：
 * 1. 不对全站记录排序，也不保留全量请求数组：一个上万轮的长会话在 Map 里永远只占 1 条，
 *    列表轮次与点开线程弹窗（`scanThread`）同为窗口内全量统计，彻底消除内外不一致；
 * 2. 同一用户下按 `sessionKey` 合并（跨 API Key 不拆分，与 `scanThread` 同口径）；
 * 3. 开启「仅错误 / 流式 / 模型」等筛选时：筛选决定哪些会话入选，
 *    会话的 `requestCount` 仍统计窗口内完整轮次（并在 `matchedCount` 记录命中轮次），
 *    点开线程可查看完整上下文且总轮次内外一致；
 * 4. 仅以 `MAX_CONVERSATION_GROUPS` 限制分组数防内存失控；触顶后优先淘汰筛选未命中的组
 *    （零命中组本就不进结果，淘汰无信息损失），腾不出才不再新增更早分组并置 `partial`，
 *    但仍继续扫完已建组会话的更早轮次；
 * 5. 全量分组结果缓存 30s（组数 ≤ `CONVERSATION_CACHE_MAX_GROUPS`），翻页/切页大小直接命中内存。
 */
export async function scanConversations(
  input: ConversationScanInput,
): Promise<ConversationScanResult> {
  const maxGroups = input.maxGroups ?? MAX_CONVERSATION_GROUPS;
  const cache = getCache();
  const cacheKey = conversationCacheKey(input, maxGroups);
  const cached = cache.get(cacheKey) as CachedConversationGroups | undefined;

  let collected: CachedConversationGroups;
  if (cached !== undefined) {
    collected = cached;
  } else {
    const dates = listIndexDates(input.start, input.end, input.maxDays);
    const startMs = input.start * 1000;
    const endMs = input.end * 1000;
    const hasFilter =
      input.sessionKey !== undefined ||
      input.model !== undefined ||
      input.status !== undefined ||
      input.failedOnly === true ||
      input.stream !== undefined;

    const groups = new Map<
      string,
      {
        row: DashcamConversationRow;
        models: Set<string>;
        lastAt: number;
        matchedCount: number;
      }
    >();
    const scannedDates: string[] = [];
    let unmatched = 0;
    let partial = false;
    // 筛选模式下零命中组的键集：触顶时优先淘汰它们（零命中组最终也会被结果层剔除，淘汰无信息损失）
    const zeroMatchedKeys = new Set<string>();
    const evictUnmatchedGroup = (): boolean => {
      const first = zeroMatchedKeys.values().next();
      if (first.done) return false;
      zeroMatchedKeys.delete(first.value);
      groups.delete(first.value);
      return true;
    };

    const consumeEntry = (entry: DashcamIndexEntry, date: string): void => {
      const at = entryEpochMillis(entry);
      if (at < startMs || at >= endMs) return;
      if (!input.knownFingerprints.has(entry.u)) unmatched += 1;
      if (!input.fingerprints.has(entry.u)) return;

      const matched = !hasFilter || matchesFilters(entry, input);
      const startedAtEpoch = Math.floor(at / 1000);
      const requestTruncated = (entry.tr & 1) === 1;
      const responseTruncated = (entry.tr & 2) === 2;

      if (entry.k === undefined) {
        // 未聚合单请求：不满足筛选时直接跳过，不白占分组名额
        if (!matched) return;
        const key = `req:${date}:${entry.t}:${entry.u}`;
        if (groups.has(key)) return;
        if (groups.size >= maxGroups && !evictUnmatchedGroup()) {
          partial = true;
          return;
        }
        const row = toSessionRow(entry, date);
        const conversationRow: DashcamConversationRow = {
          firstEpoch: startedAtEpoch,
          lastEpoch: startedAtEpoch,
          requestCount: 1,
          models: [],
          failedCount: entry.s >= 400 ? 1 : 0,
          truncatedCount: (requestTruncated ? 1 : 0) + (responseTruncated ? 1 : 0),
          totalRequestBytes: entry.rq,
          totalResponseBytes: entry.rs,
          last: row,
        };
        accumulateConversationUsage(conversationRow, usageOfIndexEntry(entry));
        groups.set(key, {
          models: new Set(entry.m === "" ? [] : [entry.m]),
          lastAt: at,
          matchedCount: 1,
          row: conversationRow,
        });
        return;
      }

      const key = `sess:${entry.k}`;
      const existing = groups.get(key);
      if (existing === undefined) {
        if (groups.size >= maxGroups && !evictUnmatchedGroup()) {
          partial = true;
          return;
        }
        const row = toSessionRow(entry, date);
        const conversationRow: DashcamConversationRow = {
          sessionKey: entry.k,
          firstEpoch: startedAtEpoch,
          lastEpoch: startedAtEpoch,
          requestCount: 1,
          models: [],
          failedCount: entry.s >= 400 ? 1 : 0,
          truncatedCount: (requestTruncated ? 1 : 0) + (responseTruncated ? 1 : 0),
          totalRequestBytes: entry.rq,
          totalResponseBytes: entry.rs,
          last: row,
        };
        accumulateConversationUsage(conversationRow, usageOfIndexEntry(entry));
        groups.set(key, {
          models: new Set(entry.m === "" ? [] : [entry.m]),
          lastAt: at,
          matchedCount: matched ? 1 : 0,
          row: conversationRow,
        });
        if (!matched) zeroMatchedKeys.add(key);
        return;
      }

      const group = existing.row;
      accumulateConversationUsage(group, usageOfIndexEntry(entry));
      group.requestCount += 1;
      if (matched) {
        if (existing.matchedCount === 0) zeroMatchedKeys.delete(key);
        existing.matchedCount += 1;
      }
      group.totalRequestBytes += entry.rq;
      group.totalResponseBytes += entry.rs;
      if (entry.s >= 400) group.failedCount += 1;
      if (requestTruncated) group.truncatedCount += 1;
      if (responseTruncated) group.truncatedCount += 1;
      if (entry.m !== "") existing.models.add(entry.m);
      if (startedAtEpoch < group.firstEpoch) group.firstEpoch = startedAtEpoch;
      if (isNewerRequest(at, entry.t, existing.lastAt, group.last.traceId)) {
        existing.lastAt = at;
        group.lastEpoch = startedAtEpoch;
        group.last = toSessionRow(entry, date);
      }
    };

    for (const date of dates) {
      const exists = await visitIndexDay(input.dir, date, {
        ...(input.streamThresholdBytes === undefined
          ? {}
          : { streamThresholdBytes: input.streamThresholdBytes }),
        onEntry: (entry) => consumeEntry(entry, date),
        onRawLine: (line) => {
          // 预筛：若能快速识别出该行属于其他已知用户，直接跳过整行 JSON.parse
          const fpMatch = FAST_FP_PATTERN.exec(line);
          const fastFp = fpMatch?.[1];
          if (
            fastFp !== undefined &&
            !input.fingerprints.has(fastFp) &&
            input.knownFingerprints.has(fastFp)
          ) {
            return;
          }
          const parsed = parseIndexLine(line);
          if (parsed !== null) consumeEntry(parsed, date);
        },
      });
      if (exists) scannedDates.push(date);
    }

    const resultGroups: DashcamConversationRow[] = [];
    for (const entry of groups.values()) {
      if (hasFilter && entry.matchedCount === 0) continue;
      resultGroups.push({
        ...entry.row,
        models: [...entry.models],
        ...(hasFilter ? { matchedCount: entry.matchedCount } : {}),
      });
    }
    resultGroups.sort(
      (a, b) =>
        (b.lastEpoch - a.lastEpoch) ||
        (a.last.traceId < b.last.traceId ? -1 : a.last.traceId > b.last.traceId ? 1 : 0),
    );

    collected = {
      groups: resultGroups,
      partial,
      scannedDates,
      unmatched,
    };
    if (resultGroups.length <= CONVERSATION_CACHE_MAX_GROUPS) {
      cache.set(cacheKey, collected, { ttl: dashcamCacheTtlMs() });
    }
  }

  const offset = input.offset ?? 0;
  const page = collected.groups.slice(offset, offset + input.limit);

  return {
    conversations: page,
    total: collected.groups.length,
    partial: collected.partial,
    scannedDates: collected.scannedDates,
    unmatched: collected.unmatched,
    hasMore: offset + input.limit < collected.groups.length || collected.partial,
  };
}

/* ------------------------------------------------------------------ */
/* 线程（一个会话键下的全部请求）                                      */
/* ------------------------------------------------------------------ */

export interface ThreadScanInput {
  dir: string;
  sessionKey: string;
  /** 该用户的指纹集合：会话键是用户可控的，必须再用指纹收口 */
  fingerprints: ReadonlySet<string>;
  start: number;
  end: number;
  maxDays: number;
  /** 向前分页游标；缺省表示取最近一页 */
  before?: ThreadCursor;
  /** 单日流式读取阈值覆盖（默认 `STREAM_INDEX_FILE_THRESHOLD_BYTES`，仅单测验证流式路径） */
  streamThresholdBytes?: number;
}

export interface ThreadScanResult {
  turns: DashcamThreadTurn[];
  fingerprints: string[];
  /** 完整序列中的轮次总数（不受分页影响） */
  total: number;
  /** 本次响应是否触及单页上限；等价于仍有更早轮次 */
  truncated: boolean;
  hasOlder: boolean;
  /** 继续向前翻页的游标，取当前页最早一轮 */
  nextCursor?: string;
  /** 当前页在完整序列中的序号范围 */
  rangeStart: number;
  rangeEnd: number;
  scannedDates: string[];
}

/**
 * 扫出某会话键下的全部请求，按时间**升序**排列。
 *
 * 只读索引、不打开 blob：线程首屏的成本与列表同阶。
 * 会话键由用户自带（`prompt_cache_key` 等），所以必须叠加指纹过滤，
 * 否则知道键就能读到别人的会话。
 */
export async function scanThread(input: ThreadScanInput): Promise<ThreadScanResult> {
  if (!SESSION_KEY_PATTERN.test(input.sessionKey)) {
    throw new DashcamQueryError("会话键不合法", [{ path: "sessionKey", message: "会话键必须是 16 位小写十六进制" }]);
  }
  const dates = listIndexDates(input.start, input.end, input.maxDays);
  const startMs = input.start * 1000;
  const endMs = input.end * 1000;
  const scannedDates: string[] = [];
  const hits: Array<{ entry: DashcamIndexEntry; date: string; at: number }> = [];
  const fingerprints = new Set<string>();

  const consumeEntry = (entry: DashcamIndexEntry, date: string): void => {
    if (entry.k !== input.sessionKey) return;
    if (!input.fingerprints.has(entry.u)) return;
    const at = entryEpochMillis(entry);
    if (at < startMs || at >= endMs) return;
    fingerprints.add(entry.u);
    hits.push({ entry, date, at });
  };

  for (const date of dates) {
    const exists = await visitIndexDay(input.dir, date, {
      ...(input.streamThresholdBytes === undefined
        ? {}
        : { streamThresholdBytes: input.streamThresholdBytes }),
      onEntry: (entry) => consumeEntry(entry, date),
      onRawLine: (line) => {
        // sessionKey 为 16 位小写十六进制，合法 JSON 中不会被转义；未包含则必不命中
        if (!line.includes(input.sessionKey)) return;
        const fpMatch = FAST_FP_PATTERN.exec(line);
        if (fpMatch?.[1] !== undefined && !input.fingerprints.has(fpMatch[1])) return;
        const parsed = parseIndexLine(line);
        if (parsed !== null) consumeEntry(parsed, date);
      },
    });
    if (exists) scannedDates.push(date);
  }

  hits.sort((a, b) => (a.at - b.at) || (a.entry.t < b.entry.t ? -1 : a.entry.t > b.entry.t ? 1 : 0));
  const total = hits.length;
  // 全局序号与 prev 必须在切片前算：翻页后页内序号会漂移，prev 也会断链。
  const ordered = hits.map((hit, position) => ({ ...hit, index: position + 1 }));
  const allTurns: DashcamThreadTurn[] = ordered.map(({ entry, date, at, index }, position) => {
    const previous = position === 0 ? undefined : ordered[position - 1];
    return {
      index,
      sessionKey: input.sessionKey,
      fingerprint: entry.u,
      date,
      traceId: entry.t,
      startedAt: entry.d,
      startedAtEpoch: Math.floor(at / 1000),
      model: entry.m,
      status: entry.s,
      stream: entry.st,
      durationMs: entry.ms,
      firstTokenMs: entry.ft,
      path: entry.p,
      requestBytes: entry.rq,
      responseBytes: entry.rs,
      requestTruncated: (entry.tr & 1) === 1,
      responseTruncated: (entry.tr & 2) === 2,
      clientAborted: (entry.tr & 4) === 4,
      clientEosClosed: (entry.tr & 8) === 8,
      gzip: { request: entry.qz, response: entry.rz },
      ...(usageOfIndexEntry(entry) === undefined ? {} : { usage: usageOfIndexEntry(entry) }),
      ...(segRefOf(entry) === undefined ? {} : { seg: segRefOf(entry) }),
      ...(entry.h === undefined ? {} : { harness: entry.h }),
      prev: previous === undefined ? null : { traceId: previous.entry.t, date: previous.date },
    };
  });

  const before = input.before;
  const eligible =
    before === undefined
      ? ordered
      : ordered.filter(
          ({ at, entry }) =>
            at < before.at || (at === before.at && entry.t < before.traceId),
        );
  const kept = eligible.slice(Math.max(0, eligible.length - MAX_THREAD_TURNS));
  const keptIndexes = new Set(kept.map((hit) => hit.index));
  const turns = allTurns.filter((turn) => keptIndexes.has(turn.index));
  const first = kept[0];
  const last = kept.at(-1);
  const hasOlder = eligible.length > kept.length;

  return {
    turns,
    fingerprints: [...fingerprints],
    total,
    truncated: hasOlder,
    hasOlder,
    ...(first === undefined ? {} : { nextCursor: `${first.at}:${first.entry.t}` }),
    rangeStart: first?.index ?? 0,
    rangeEnd: last?.index ?? 0,
    scannedDates,
  };
}
