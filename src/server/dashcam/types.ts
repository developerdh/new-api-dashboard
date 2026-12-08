/**
 * 监控记录的类型契约（`newapi.dashcam.v1`）。
 *
 * 口径来源：`docs/dashcam/02-design.md` §5（索引字段）、§7.4（归一化信封）；
 * 索引字段名与 `dashcam/capture.go` 的 `indexEntry` **一一对应，不得重命名**——
 * 那是采集与展示之间唯一的共享契约。
 *
 * 本文件只放类型与常量，不含任何 IO；客户端可用 `import type` 引用，不会打进运行时依赖。
 */

/** 归一化信封版本：协议演进时靠它兼容旧数据。 */
export const DASHCAM_SCHEMA = "newapi.dashcam.v1";

/** 采集侧白名单协议（`CAPTURE_PATHS`），未知路径保留原始报文。 */
export type DashcamProtocol =
  | "openai-chat"
  | "openai-completions"
  | "anthropic-messages"
  | "openai-responses"
  | "unknown";

/** 索引行（`index/<date>.ndjson`），字段名短名与 `capture.go` 一致。 */
export interface DashcamIndexEntry {
  /** trace id，等于文件名 */
  t: string;
  /** 调用方指纹 `sha256(Authorization)[:12]`，等于二级目录名；无凭据为 `_anon` */
  u: string;
  /** 开始时间，RFC3339Nano */
  d: string;
  /** 请求路径 */
  p: string;
  /** 模型名（代理仅从请求体前 8KB 提取，可能为空） */
  m: string;
  /** HTTP 状态码 */
  s: number;
  /** 是否流式请求 */
  st: boolean;
  /** 总耗时（毫秒） */
  ms: number;
  /** 首字节耗时（毫秒），无输出为 0 */
  ft: number;
  /** 请求落盘字节数（截断后的实际值） */
  rq: number;
  /** 响应落盘字节数（截断后的实际值） */
  rs: number;
  /** 请求文件是否 gzip */
  qz: boolean;
  /** 响应文件是否 gzip */
  rz: boolean;
  /** 截断位掩码：1=请求截断，2=响应截断 */
  tr: number;
  /** 上游错误信息 */
  e?: string;
  /** 客户端 IP */
  ip?: string;
  /** 会话键哈希（sha256(key) 前 16 位）；缺失表示该请求没有可用会话标识 */
  k?: string;
  /**
   * 客户端 harness 名（采集端识别，08-session-aggregation-design §7）。
   * 采集端固定词表 dsh / codex / claude-code / opencode（可随演进扩展），
   * 读取侧宽松校验 `[a-z0-9-]{1,32}`；未识别客户端缺省。仅识别标签，不参与聚合。
   */
  h?: string;
  /**
   * token 用量（采集时从响应正文 best-effort 提取，见 dashcam/usage.go）：
   * pt=输入 / ct=输出 / cc=缓存命中输入 / cw=缓存写入。
   * 旧版采集或解析失败时缺省，看板对这类行回退到读时水合或显示 —。
   */
  pt?: number;
  ct?: number;
  cc?: number;
  cw?: number;
  /**
   * 段式打包（D-P5，`seg-<HH>-<seq>.pack`）：记录所在段文件名。
   * 缺失 = 旧的两文件布局（`<trace>.req[.gz]` / `.res[.gz]`），读取方按此选路径。
   */
  seg?: string;
  /**
   * 段内记录起始偏移（指向 14B 二进制头）。采集端 omitempty 会略去段内首条的 0，
   * 读取方缺省视为 0；其余值缺失或非法时该行按旧布局回退。
   */
  off?: number;
  /** 段内整条记录字节数（14B 头 + req/res payload，gzip 后）。 */
  ln?: number;
}

/**
 * 单次请求的 token 用量。
 *
 * 首选来源是**索引字段**（采集端提取的 `pt/ct/cc/cw`，见 dashcam/usage.go）；
 * 索引没有时（旧数据），服务端才对「当前页可见行」惰性读正文水合：
 * 预算 `DASHCAM_USAGE_HYDRATE_MAX` 之外的行不带该字段，界面显示 `—`。
 */
export interface DashcamUsage {
  promptTokens?: number;
  completionTokens?: number;
  /** 命中缓存的输入 token */
  cachedTokens?: number;
  /** 写入缓存的 token（Anthropic 专有） */
  cacheWriteTokens?: number;
}

/** 段式打包定位（D-P5）：索引 seg/off/ln 的读取方视角；缺失 = 旧的两文件布局。 */
export interface DashcamSegRef {
  /** 段文件名（`seg-<HH>-<seq>.pack`） */
  name: string;
  /** 段内记录起始偏移（指向 14B 二进制头） */
  off: number;
  /** 段内整条记录字节数 */
  ln?: number;
}

/** 列表行（API 响应与界面共用）。 */
export interface DashcamSessionRow {
  traceId: string;
  /** 调用方指纹；详情仅用于同日同名 trace 消歧。 */
  fp: string;
  /** 索引日期 `YYYY-MM-DD`（详情接口必传，避免客户端自行推算）。 */
  date: string;
  /** 原样 RFC3339Nano（东八区），仅用于展示。 */
  startedAt: string;
  /** 解析后的 Unix 秒，便于格式化与排序。 */
  startedAtEpoch: number;
  path: string;
  protocol: DashcamProtocol;
  model: string;
  status: number;
  stream: boolean;
  durationMs: number;
  firstTokenMs: number;
  requestBytes: number;
  responseBytes: number;
  requestTruncated: boolean;
  responseTruncated: boolean;
  /** 客户端在响应流拷贝中途断开（索引 tr bit4，D6）：记录为部分响应，非尺寸截断 */
  clientAborted: boolean;
  /** 客户端断开时响应已含流结束标记（索引 tr bit8）：收尾断开，记录完整 */
  clientEosClosed: boolean;
  gzip: { request: boolean; response: boolean };
  /** 索引 `e` 字段（上游错误串），成功时缺省。 */
  error?: string;
  /** 客户端 IP（索引 `ip`）。 */
  ip?: string;
  /** 会话键哈希；缺失时该请求独立成行（未聚合） */
  sessionKey?: string;
  /** 客户端 harness 名（索引 `h` 解码）；未识别客户端缺省，仅展示不参与聚合 */
  harness?: string;
  /** 该请求的 token 用量（正文可读且解析成功时由服务端水合） */
  usage?: DashcamUsage;
  /** 段式定位（usage 水合兜底读正文用；索引 seg/off/ln，旧布局行缺省） */
  seg?: DashcamSegRef;
}

/** 会话级聚合行（`group=session` 时返回，同一用户下按 `sessionKey` 合并）。 */
export interface DashcamConversationRow {
  /** 会话键哈希；缺省表示未聚合（单请求，各自成行） */
  sessionKey?: string;
  /** 会话内最早 / 最晚请求时间（Unix 秒） */
  firstEpoch: number;
  lastEpoch: number;
  /** 会话在时间窗内的完整请求数（轮次），与点开线程弹窗的 `total` 同口径 */
  requestCount: number;
  /** 开启请求级筛选（形态 / 仅错误 / 模型等）时，该会话命中筛选的轮次数；无筛选时缺省 */
  matchedCount?: number;
  /** 去重后的模型名 */
  models: string[];
  /** 失败请求数（status >= 400） */
  failedCount: number;
  /** 请求或响应带截断标记的次数 */
  truncatedCount: number;
  totalRequestBytes: number;
  totalResponseBytes: number;
  /**
   * 会话内 token 累计（窗口内全部轮次，不受请求级筛选影响）；
   * 直接取索引的 pt/ct/cc/cw，不读正文。字段缺失表示无轮次提供该值。
   */
  usage?: DashcamUsage;
  /** 有几轮带 token 数据（用于提示累计覆盖度） */
  usageTurns?: number;
  /** 会话内最新一条请求（未聚合时即该请求本身，用于打开详情 / 线程锚点） */
  last: DashcamSessionRow;
}

/** 会话线程中的一轮（一个请求 = 一轮）。 */
export interface DashcamThreadTurn {
  /** 轮次序号，1 起，按时间升序 */
  index: number;
  sessionKey: string;
  fingerprint: string;
  date: string;
  traceId: string;
  startedAt: string;
  startedAtEpoch: number;
  model: string;
  status: number;
  stream: boolean;
  durationMs: number;
  firstTokenMs: number;
  path: string;
  requestBytes: number;
  responseBytes: number;
  requestTruncated: boolean;
  responseTruncated: boolean;
  /** 客户端在响应流拷贝中途断开（索引 tr bit4，D6）：记录为部分响应，非尺寸截断 */
  clientAborted: boolean;
  /** 客户端断开时响应已含流结束标记（索引 tr bit8）：收尾断开，记录完整 */
  clientEosClosed: boolean;
  gzip: { request: boolean; response: boolean };
  /** 客户端 harness 名（索引 `h` 解码）；未识别客户端缺省，仅展示不参与聚合 */
  harness?: string;
  /** 该轮的 token 用量（线程接口按预算水合最近若干轮，其余轮缺省） */
  usage?: DashcamUsage;
  /** 段式定位（usage 水合兜底读正文用；索引 seg/off/ln，旧布局行缺省） */
  seg?: DashcamSegRef;
  /** 上一轮的定位信息（详情接口算增量用），首轮为 null。 */
  prev: { traceId: string; date: string } | null;
}

/** 会话线程（点开一个聚合会话时返回；只读索引，不读 blob）。 */
export interface DashcamThread {
  sessionKey: string;
  /** 线程内出现的指纹（正常只有 1 个；多指纹说明会话键跨 key 复用） */
  fingerprints: string[];
  /** 时间升序；每页最多 `MAX_THREAD_TURNS` 条 */
  turns: DashcamThreadTurn[];
  /** 完整序列中的轮次总数（不受分页影响） */
  total: number;
  /** 本次响应是否触及单页上限 */
  truncated: boolean;
  /** 是否仍有更早轮次可加载 */
  hasOlder: boolean;
  /** 继续向前翻页的游标，取当前页最早一轮；无更早轮次时缺省 */
  nextCursor?: string;
  /** 当前页在完整序列中的序号范围；空页为 0 */
  rangeStart: number;
  rangeEnd: number;
  scannedDates: string[];
}

/**
 * 线程增量：本轮请求相对上一轮的**新增消息**。
 *
 * 用途：同一会话几十条请求，各自打开时前面的上下文完全重复；
 * 增量只保留 lcp（最长公共前缀）之后的部分，并标出前缀是否连续。
 */
export interface DashcamThreadDelta {
  prevTraceId: string;
  /** 上一轮请求的消息条数 */
  priorMessages: number;
  /** 本轮请求与上一轮的公共前缀条数 */
  commonPrefix: number;
  /** 本轮新增的消息（`seq` 沿用当前信封的请求序号） */
  news: DashcamBlock[];
  /** 前缀是否完整包含上一轮上下文；false = 不连续（历史被裁剪 / 并发分支 / 换了会话键） */
  continuous: boolean;
  /** 无法取得上一轮正文时的原因 */
  reason?: "prev_missing" | "prev_parse_failed";
}

/** 列表响应体。 */
export interface DashcamSessionList {
  /** 记录目录是否可用；false 时界面显示提示条而不是错误态。 */
  available: boolean;
  /** 是否按会话聚合（`group=session`） */
  grouped: boolean;
  sessions: DashcamSessionRow[];
  /** 会话级行（仅 grouped=true 时返回） */
  conversations?: DashcamConversationRow[];
  /** 当前页码（1 基） */
  page: number;
  /** 每页条数 */
  pageSize: number;
  /**
   * 总条数：聚合模式为会话数（全量分组得到）；
   * 请求模式不做全量扫描，返回 `null`（界面只显示「第 N 页」）。
   */
  total: number | null;
  /** 总页数；`total` 为 null 时同样为 null。 */
  totalPages: number | null;
  /** 聚合扫描是否因分组数上限只覆盖了部分会话（此时 `total` 偏小，但已展示会话的轮次仍完整）。 */
  partial?: boolean;
  /** 实际读过的索引日期（排障用）。 */
  scannedDates: string[];
  /** 该用户可用的 token 指纹数。 */
  fingerprintCount: number;
  /** tokens 表不可读时的降级原因。 */
  lookupError?: "permission_denied" | "unavailable";
  /** 已扫描范围内、指纹无法归属任何用户的条数（无效/匿名 key）。 */
  unmatched?: number;
  /** 生效的单日过滤（`YYYY-MM-DD`），未按时缺省。 */
  date?: string;
  /**
   * 采集端抽样状态（D-P2，读自 `DASHCAM_DIR/meta.json`，仅开启时返回）：
   * 按调用方指纹整体抽样，未抽中的调用方不产生任何记录，
   * 请求量等汇总只反映被抽中部分——总量口径以 New API 主库为准。
   */
  sampling?: { modulus: number; keep: number };
}

export type DashcamRole = "system" | "user" | "assistant" | "tool" | "unknown";

/** 块类型：避免纯文本假设丢结构（02-design §7.4）。 */
export type DashcamKind = "text" | "tool_call" | "tool_result" | "image" | "other";

/** 展开后的内容块：`seq` 全局递增，`messageIndex` 保留原始消息序号。 */
export interface DashcamBlock {
  seq: number;
  messageIndex: number;
  role: DashcamRole;
  kind: DashcamKind;
  text?: string;
  tool?: { name?: string; callId?: string; arguments?: string };
  image?: { mime: string; bytes: number; sha256: string };
}

/** 请求侧归一化结果。 */
export interface DashcamRequestBody {
  path: string;
  protocol: DashcamProtocol;
  model: string;
  stream: boolean;
  messages: DashcamBlock[];
  tools?: Array<{ name: string; description?: string }>;
  truncated: boolean;
  bytes: number;
  parseError?: string;
}

/** 响应侧归一化结果。 */
export interface DashcamResponseBody {
  status: number;
  finishReason?: string;
  outputs: DashcamBlock[];
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    /** 命中缓存的输入 token（OpenAI `*_tokens_details.cached_tokens` / Anthropic `cache_read_input_tokens`） */
    cachedTokens?: number;
    /** 写入缓存的 token（Anthropic `cache_creation_input_tokens`） */
    cacheWriteTokens?: number;
  };
  error?: { code?: string; type?: string; message?: string };
  stream?: { events: number; done: boolean };
  truncated: boolean;
  bytes: number;
  parseError?: string;
}

/** 归一化信封（02-design §7.4 + 错误体/截断兜底）。 */
export interface DashcamEnvelope {
  schema: typeof DASHCAM_SCHEMA;
  traceId: string;
  request: DashcamRequestBody;
  response: DashcamResponseBody;
  meta: {
    truncated: number;
    latencyMs: number;
    firstTokenMs: number;
    capturedAt: string;
    requestBytes: number;
    responseBytes: number;
    gzip: { request: boolean; response: boolean };
    ip?: string;
  };
}

/** 详情响应体：信封 + 原始报文（按上限截断）+ 可选的线程增量。 */
export interface DashcamSessionDetail {
  envelope: DashcamEnvelope;
  raw: {
    request: string;
    response: string;
    requestTruncated: boolean;
    responseTruncated: boolean;
  };
  /** 仅当请求带 `prev`/`prevDate` 且上一轮可读时返回。 */
  delta?: DashcamThreadDelta;
}
