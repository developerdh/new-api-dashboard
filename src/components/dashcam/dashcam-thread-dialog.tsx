"use client";

/**
 * 会话线程抽屉：把一个会话键下的多轮请求按时间排开，每轮只展示**本轮新增**。
 *
 * 为什么需要它：同一会话里客户端每轮都把完整历史重发一遍，单请求视图打开
 * 第 37 轮只能看到前 36 轮的回放。列表层聚合解决"几十行长得一样"，
 * 这里解决"打开后内容长得一样"——靠服务端算的消息前缀差分（`delta`）。
 *
 * 交互取向：
 * - 打开即展开**最后一轮**（管理员最常看的是刚刚那次）；
 * - 每轮正文按需加载（一次 3 个文件读），不预取全部轮次；
 * - 开头的系统提示 / 上一轮回答归入「上下文回放」默认折叠，不与本轮输入抢占注意力；
 * - 与上一轮不连续（历史被裁剪 / 并发分支）时明确提示，而不是假装是同一串上下文。
 */
import { ChevronRight, Loader2, Maximize2, Minimize2, RotateCw, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import {
  blockMatches,
  EMPTY_BLOCK_FILTER,
  isDefaultFilter,
  MessageFilterBar,
  type BlockFilter,
} from "@/components/dashcam/dashcam-message-filters";
import { StatusBadge, Tag } from "@/components/dashcam/badges";
import { MessageBlock } from "@/components/dashcam/message-block";
import { mergeThreadPages, sortTurnsDescending } from "@/components/dashcam/thread-page";
import { ThreadUserInputs } from "@/components/dashcam/thread-user-inputs";
import { TokenPair } from "@/components/dashcam/token-pair";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { formatBytes, formatDateTimeSecond, formatNumber, formatPercent } from "@/lib/format";
import { computeEffectiveUsage } from "@/lib/token-summary";
import { useApi } from "@/lib/use-api";
import { cn } from "@/lib/utils";
import type {
  DashcamBlock,
  DashcamConversationRow,
  DashcamProtocol,
  DashcamSessionDetail,
  DashcamThread,
  DashcamThreadTurn,
  DashcamUsage,
} from "@/server/dashcam/types";

function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold text-muted-foreground">
      <span>{children}</span>
      <span className="h-px flex-1 bg-border" />
      {aside}
    </div>
  );
}

/**
 * 会话级 token 汇总：服务端从索引字段累加，不读正文。
 * 展示有效口径——总计 = 有效输入 + 输出；Anthropic 的有效输入含缓存读写，
 * OpenAI 语义的 prompt_tokens 已含缓存，不重复相加（见 docs/db-schema-notes.md §3.7）。
 */
function ConversationTokenSummary({
  usage,
  turns,
  protocol,
}: {
  usage?: DashcamUsage;
  turns?: number;
  protocol?: DashcamProtocol;
}) {
  const effective = computeEffectiveUsage(usage, protocol);
  if (effective === undefined) {
    return (
      <span className="text-muted-foreground" title="旧采集记录没有 token 字段">
        Token —
      </span>
    );
  }
  const {
    inputTokens,
    outputTokens,
    effectiveInputTokens,
    effectiveTotalTokens,
    cachedTokens,
    cacheWriteTokens,
    cacheOutsidePrompt,
    cacheHitRate,
  } = effective;
  const coverage = turns === undefined ? "" : ` · ${turns} 轮有 token 数据`;
  const display = (value: number | undefined) => (value === undefined ? "—" : formatNumber(value));
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span
        className="rounded-md border px-1.5 py-0.5 tabular-nums"
        title={`会话内累计：总计 = 有效输入 + 输出；有效输入 = 新输入${cacheOutsidePrompt ? " + 缓存读 + 缓存写" : "（该协议语义下已含缓存读）"}。字段缺失显示 —${coverage}`}
      >
        总计 {display(effectiveTotalTokens)}
      </span>
      <span
        className="rounded-md bg-info/15 px-1.5 py-0.5 tabular-nums text-info"
        title={`输入 token 累计（有效口径）：新输入${display(inputTokens)}${cacheOutsidePrompt ? ` + 缓存读 ${formatNumber(cachedTokens)} + 缓存写 ${formatNumber(cacheWriteTokens)}` : "（prompt_tokens 已含缓存，不重复计）"}`}
      >
        输入 {display(effectiveInputTokens)}
      </span>
      <span
        className="rounded-md bg-success/15 px-1.5 py-0.5 tabular-nums text-success"
        title="输出 token 累计"
      >
        输出 {display(outputTokens)}
      </span>
      <span
        className="rounded-md bg-warning/20 px-1.5 py-0.5 text-[10px] tabular-nums text-warning"
        title={`缓存命中输入 token 累计；命中率 = 缓存读 / 有效输入${cacheHitRate === undefined ? "（分母未知或为 0）" : ` = ${formatPercent(cacheHitRate)}`}`}
      >
        缓存命中 {formatNumber(cachedTokens)}
        {cacheHitRate === undefined ? null : (
          <span className="ml-1">· {formatPercent(cacheHitRate)}</span>
        )}
      </span>
      {cacheWriteTokens > 0 ? (
        <span
          className="rounded-md bg-warning/20 px-1.5 py-0.5 text-[10px] tabular-nums text-warning"
          title="缓存写入 token 累计（Anthropic 专有）"
        >
          缓存写入 {formatNumber(cacheWriteTokens)}
        </span>
      ) : null}
    </span>
  );
}

/** 详情接口地址；线程正文与「用户输入」视图共用同一口径。 */
function detailUrlOf(userId: string, turn: DashcamThreadTurn): string {
  const params = new URLSearchParams({ date: turn.date, userId, fp: turn.fingerprint });
  if (turn.prev !== null) {
    params.set("prev", turn.prev.traceId);
    params.set("prevDate", turn.prev.date);
  }
  return `/api/dashcam/sessions/${encodeURIComponent(turn.traceId)}?${params.toString()}`;
}

type ThreadView = "conversation" | "inputs";

interface ThreadPageState {
  key: string;
  turns: DashcamThreadTurn[];
  total: number;
  hasOlder: boolean;
  /** 本次请求实际使用的游标；决定 URL，不等于下一次可点的游标 */
  cursor?: string;
  /** 已完成合并的游标标记（"" 代表首屏无游标页）；仅由合并写入，与 cursor 职责分离 */
  mergedCursor?: string;
  /** 下一次「加载更早」使用的游标 */
  nextCursor?: string;
  rangeStart: number;
  rangeEnd: number;
}

function emptyPage(key: string): ThreadPageState {
  return { key, turns: [], total: 0, hasOlder: false, rangeStart: 0, rangeEnd: 0 };
}

/** 本轮输入的拆分：开头的系统提示 / 上一轮回答属于「回放」，其余是本轮真正新说的。 */
function splitNews(blocks: DashcamBlock[]): { replay: DashcamBlock[]; fresh: DashcamBlock[] } {
  const firstUser = blocks.findIndex((block) => block.role === "user");
  if (firstUser <= 0) return { replay: [], fresh: blocks };
  return { replay: blocks.slice(0, firstUser), fresh: blocks.slice(firstUser) };
}

function DeltaHint({ detail, turn }: { detail: DashcamSessionDetail; turn: DashcamThreadTurn }) {
  const delta = detail.delta;
  if (turn.prev === null) {
    return (
      <p className="text-[11px] text-muted-foreground">
        首轮请求 · 完整上下文 {detail.envelope.request.messages.length} 项
      </p>
    );
  }
  if (delta === undefined) {
    return <p className="text-[11px] text-muted-foreground">未能计算增量，展示完整上下文。</p>;
  }
  if (delta.reason !== undefined) {
    return (
      <p className="rounded-lg border border-dashed px-3 py-1.5 text-[11px] text-muted-foreground">
        {delta.reason === "prev_missing"
          ? "更早一轮请求正文已被清理（超出保留期或截断），这里展示完整上下文。"
          : "更早一轮请求正文无法解析，这里展示完整上下文。"}
      </p>
    );
  }
  if (!delta.continuous) {
    return (
      <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-1.5 text-[11px] leading-5">
        与更早一轮<b>不连续</b>：更早一轮 {delta.priorMessages} 项里只有 {delta.commonPrefix} 项出现在本轮
        请求中。常见原因是上下文超限被裁剪、并发分支，或客户端换了会话键 —— 此处按完整上下文展示。
      </p>
    );
  }
  return (
    <p className="text-[11px] text-muted-foreground">
      接续更早一轮 {delta.priorMessages} 项上下文 · 本轮新增{" "}
      <b className="text-foreground">{delta.news.length}</b> 项
    </p>
  );
}

function TurnBody({
  userId,
  turn,
  filter,
  highlight,
  onDetail,
}: {
  userId: string;
  turn: DashcamThreadTurn;
  filter: BlockFilter;
  /** 已 trim 的关键词，仅用于命中高亮。 */
  highlight: string;
  /** 末轮详情就绪时上抛，供「用户输入」视图复用，避免重复读正文。 */
  onDetail?: (detail: DashcamSessionDetail) => void;
}) {
  const [rawOpen, setRawOpen] = useState(false);
  const [replayOpen, setReplayOpen] = useState(false);

  const api = useApi<DashcamSessionDetail>(detailUrlOf(userId, turn));
  useEffect(() => {
    if (api.data !== undefined && onDetail !== undefined) onDetail(api.data);
  }, [api.data, onDetail]);

  if (api.loading && api.data === undefined) {
    return (
      <div className="flex items-center gap-2 px-3 py-4 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        正在读取本轮正文…
      </div>
    );
  }
  if (api.error !== undefined) {
    return (
      <div className="flex items-center gap-3 px-3 py-4 text-xs">
        <span className="text-muted-foreground">{api.error.message}</span>
        <Button type="button" size="sm" variant="outline" onClick={api.refresh}>
          <RotateCw className="mr-1 size-3" />
          重试
        </Button>
      </div>
    );
  }
  if (api.data === undefined) return null;

  const { envelope } = api.data;
  const filtering = !isDefaultFilter(filter);
  const news = api.data.delta?.news ?? envelope.request.messages;
  const { replay, fresh } = splitNews(news);
  const outputs = envelope.response.outputs;
  // 过滤只隐藏不匹配的内容块，分节结构与计数照旧，避免"筛完不知道少了什么"
  const match = (block: DashcamBlock): boolean => blockMatches(block, filter);
  const freshShown = filtering ? fresh.filter(match) : fresh;
  const outputsShown = filtering ? outputs.filter(match) : outputs;
  const replayShown = filtering ? replay.filter(match) : replay;
  const parseError = envelope.request.parseError ?? envelope.response.parseError;
  const usage = envelope.response.usage;
  // 标题三分支显式化（替代嵌套三元）
  const inputSectionTitle = rawOpen
    ? "原始报文"
    : filtering
      ? `本轮输入 · 命中 ${freshShown.length} / ${fresh.length} 项`
      : `本轮输入 · ${fresh.length} 项`;

  return (
    <div className="flex flex-col gap-4 border-t px-3 py-3">
      <DeltaHint detail={api.data} turn={turn} />

      {parseError === undefined ? null : (
        <p className="rounded-lg border bg-warning/10 px-3 py-1.5 text-[11px]">
          正文可能不完整（{parseError}），可切到原始报文查看。
        </p>
      )}

      <div>
        <SectionTitle
          aside={
            <button
              type="button"
              className="text-[11px] font-normal text-primary hover:underline"
              onClick={() => setRawOpen((value) => !value)}
            >
              {rawOpen ? "看结构化" : "看原始报文"}
            </button>
          }
        >
          {inputSectionTitle}
        </SectionTitle>

        {rawOpen ? (
          <div className="flex flex-col gap-2">
            <pre className="max-h-60 overflow-auto rounded-lg border bg-muted/30 p-3 text-[11px] leading-5 whitespace-pre-wrap break-all">
              {api.data.raw.request === "" ? "（空）" : api.data.raw.request}
            </pre>
            {api.data.raw.requestTruncated ? (
              <p className="text-[11px] text-muted-foreground">请求原文超过预览上限，仅显示前一段。</p>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {replay.length === 0 ? null : (
              <>
                <button
                  type="button"
                  onClick={() => setReplayOpen((value) => !value)}
                  className="w-full rounded-lg border border-dashed px-3 py-1.5 text-left text-[11px] text-muted-foreground hover:bg-muted/40"
                >
                  上下文回放 {replay.length} 项（系统提示 / 上一轮回答）
                  {filtering ? ` · 命中 ${replayShown.length}` : ""}
                  {replayOpen ? " · 点击收起" : " · 点击展开"}
                </button>
                {replayOpen
                  ? replayShown.map((block) => (
                      <MessageBlock key={`r-${block.seq}`} block={block} keyword={highlight} />
                    ))
                  : null}
              </>
            )}
            {freshShown.length === 0 ? (
              <p className="rounded-lg border border-dashed px-3 py-3 text-xs text-muted-foreground">
                {filtering
                  ? "当前筛选条件下没有本轮输入。"
                  : "本轮没有新增输入（可能是重试或工具结果续接，见回放）。"}
              </p>
            ) : (
              freshShown.map((block) => (
                <MessageBlock key={`f-${block.seq}`} block={block} keyword={highlight} />
              ))
            )}
          </div>
        )}
      </div>

      <div>
        <SectionTitle aside={<span className="text-[11px] font-normal">{turn.stream ? "流式" : "JSON"}</span>}>
          {filtering ? `本轮响应 · 命中 ${outputsShown.length} / ${outputs.length} 项` : `本轮响应 · ${outputs.length} 项`}
        </SectionTitle>
        {envelope.response.error === undefined ? null : (
          <div className="mb-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs leading-6">
            <span className="font-semibold text-destructive">
              {envelope.response.error.code ?? "error"}
            </span>
            <br />
            {envelope.response.error.message}
          </div>
        )}
        {outputsShown.length === 0 && envelope.response.error === undefined ? (
          <p className="rounded-lg border border-dashed px-3 py-3 text-xs text-muted-foreground">
            {filtering ? "当前筛选条件下没有返回内容。" : "无返回内容（可能被截断或非对话接口）。"}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {outputsShown.map((block) => (
              <MessageBlock key={`o-${block.seq}`} block={block} keyword={highlight} />
            ))}
          </div>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          {envelope.response.finishReason === undefined ? null : (
            <span className="rounded-md border px-1.5 py-0.5">
              finish_reason {envelope.response.finishReason}
            </span>
          )}
          {usage === undefined ? null : (
            <TokenPair usage={usage} />
          )}
          <span className="rounded-md border px-1.5 py-0.5">
            正文 {formatBytes(envelope.request.bytes)} → {formatBytes(envelope.response.bytes)}
          </span>
        </div>
      </div>
    </div>
  );
}

function TurnCard({
  userId,
  turn,
  open,
  onToggle,
  filter,
  highlight,
  onDetail,
  testId,
}: {
  userId: string;
  turn: DashcamThreadTurn;
  open: boolean;
  onToggle: () => void;
  filter: BlockFilter;
  highlight: string;
  onDetail?: (detail: DashcamSessionDetail) => void;
  /** e2e 定位用（tests/e2e/TESTIDS.md）；挂在轮次卡片根节点，data-turn 为轮次序号 */
  testId?: string;
}) {
  return (
    <div data-testid={testId} data-turn={turn.index} className={`rounded-xl border ${open ? "bg-card" : "bg-card/60"}`}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left"
      >
        <ChevronRight
          className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-90" : ""}`}
        />
        <span className="w-8 shrink-0 text-[11px] tabular-nums text-muted-foreground">
          #{turn.index}
        </span>
        <span className="shrink-0 font-mono text-[11px]">{formatDateTimeSecond(turn.startedAtEpoch)}</span>
        <StatusBadge status={turn.status} />
        <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
          {turn.model === "" ? "—" : turn.model}
          {turn.requestTruncated || turn.responseTruncated ? " · 截断" : ""}
          {turn.clientAborted ? " · 客户端中断" : ""}
          {turn.clientEosClosed ? " · 客户端收尾断开" : ""}
        </span>
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
          {turn.durationMs} ms
        </span>
        {turn.usage === undefined ? (
          <span
            className="shrink-0 text-[11px] text-muted-foreground"
            title={`正文 ${formatBytes(turn.requestBytes)} → ${formatBytes(turn.responseBytes)}（token 需读正文，超出本轮水合预算或不可读）`}
          >
            —
          </span>
        ) : (
          <TokenPair
            usage={turn.usage}
            className="shrink-0"
          />
        )}
      </button>
      {open ? (
        <TurnBody userId={userId} turn={turn} filter={filter} highlight={highlight} onDetail={onDetail} />
      ) : null}
    </div>
  );
}

export function DashcamThreadDialog({
  userId,
  conversation,
  start,
  end,
  onClose,
}: {
  userId: string;
  conversation: DashcamConversationRow | null;
  start: number;
  end: number;
  onClose: () => void;
}) {
  const sessionKey = conversation?.sessionKey;
  const activeKey = sessionKey ?? "";
  // 过滤词按会话键存（key 不匹配即视为默认）：切换会话时旧搜索词自动失效，
  // 与下方 overrideState 同一防御模式（避免 effect 内同步 setState）
  const [filterState, setFilterState] = useState<{
    key: string;
    filter: BlockFilter;
    keywordInput: string;
  }>({ key: "", filter: EMPTY_BLOCK_FILTER, keywordInput: "" });
  const current = filterState.key === activeKey
    ? filterState
    : { key: activeKey, filter: EMPTY_BLOCK_FILTER, keywordInput: "" };
  const filter = current.filter;
  const keywordInput = current.keywordInput;
  const mutateFilterState = (
    mutate: (base: { filter: BlockFilter; keywordInput: string }) => Partial<{
      filter: BlockFilter;
      keywordInput: string;
    }>,
  ): void =>
    setFilterState((s) => {
      const base =
        s.key === activeKey ? s : { key: activeKey, filter: EMPTY_BLOCK_FILTER, keywordInput: "" };
      const next = mutate({ filter: base.filter, keywordInput: base.keywordInput });
      return {
        key: activeKey,
        filter: next.filter ?? base.filter,
        keywordInput: next.keywordInput ?? base.keywordInput,
      };
    });
  // 防抖：输入停顿 180ms 后再过滤，与详情抽屉一致，避免长会话逐键全量扫描
  useEffect(() => {
    const timer = setTimeout(() => {
      mutateFilterState((base) => ({
        filter: { ...base.filter, query: base.keywordInput.trim().toLowerCase() },
      }));
    }, 180);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mutateFilterState 随 activeKey 闭包更新，依赖其宿主 key 即可
  }, [keywordInput, activeKey]);
  const resetFilters = (): void => {
    mutateFilterState(() => ({ filter: EMPTY_BLOCK_FILTER, keywordInput: "" }));
  };
  // 全屏是视图偏好，切换会话时保持——习惯全屏看长报文的人不会想每次都退回去
  const [full, setFull] = useState(false);
  /**
   * 用户手动覆盖的开合状态；未覆盖时「最后一轮」默认展开。
   * 带着 `key` 存：抽屉不卸载，切换会话时旧状态必须自动失效，否则会串到新会话上。
   */
  const [overrideState, setOverrideState] = useState<{
    key: string;
    map: Record<number, boolean>;
  }>({ key: "", map: {} });
  const override = overrideState.key === (sessionKey ?? "") ? overrideState.map : {};
  const setOverride = (index: number, next: boolean): void => {
    setOverrideState((current) => {
      const base = current.key === (sessionKey ?? "") ? current.map : {};
      return { key: sessionKey ?? "", map: { ...base, [index]: next } };
    });
  };

  // 视图与搜索词同样按会话键隔离；切换会话不会把上一会话的视图带过来。
  const [viewState, setViewState] = useState<{ key: string; view: ThreadView }>({
    key: "",
    view: "conversation",
  });
  const view = viewState.key === activeKey ? viewState.view : "conversation";
  const setView = (next: ThreadView): void => setViewState({ key: activeKey, view: next });
  const [inputQueryState, setInputQueryState] = useState<{ key: string; value: string }>({
    key: "",
    value: "",
  });
  const inputQuery = inputQueryState.key === activeKey ? inputQueryState.value : "";

  // 已加载轮次按会话键累加；cursor 是本次请求实际使用的游标，nextCursor 留给下一次点击。
  const [pageState, setPageState] = useState<ThreadPageState>(emptyPage(""));
  const page = pageState.key === activeKey ? pageState : emptyPage(activeKey);
  const turns = page.turns;
  const sortedTurns = useMemo(() => sortTurnsDescending(turns), [turns]);
  const latestTurn = turns.length === 0 ? undefined : turns.reduce((a, b) => (b.index > a.index ? b : a));
  const latestIndex = latestTurn?.index ?? 0;

  const baseUrl =
    sessionKey === undefined
      ? null
      : `/api/dashcam/conversations/${sessionKey}?userId=${encodeURIComponent(userId)}&start=${start}&end=${end}`;
  const url =
    baseUrl === null || page.cursor === undefined
      ? baseUrl
      : `${baseUrl}&before=${encodeURIComponent(page.cursor)}`;
  const api = useApi<DashcamThread>(url);

  useEffect(() => {
    if (api.data === undefined || url === null || api.dataUrl !== url) return;
    if (sessionKey === undefined || api.data.sessionKey !== sessionKey) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 接口数据到达后收敛分页累加状态，非渲染期同步
    setPageState((s) => {
      const base = s.key === activeKey ? s : emptyPage(activeKey);
      // 同一游标的数据已合并过（mergedCursor 只由合并写入；"" 代表首屏无游标页）：
      // 避免 effect 重跑反复 prepend。cursor 会被 loadOlder 提前改写，不能兼任该标记。
      if (base.mergedCursor === (page.cursor ?? "")) return s;
      return {
        key: activeKey,
        turns: mergeThreadPages(base.turns, api.data?.turns ?? []),
        total: api.data?.total ?? 0,
        hasOlder: api.data?.hasOlder ?? false,
        cursor: page.cursor,
        mergedCursor: page.cursor ?? "",
        ...(api.data?.nextCursor === undefined ? {} : { nextCursor: api.data.nextCursor }),
        rangeStart: api.data?.rangeStart ?? 0,
        rangeEnd: api.data?.rangeEnd ?? 0,
      };
    });
  }, [api.data, api.dataUrl, url, activeKey, page.cursor, sessionKey]);

  const loadOlder = (): void => {
    if (page.nextCursor === undefined) return;
    setPageState((s) => (s.key === activeKey ? { ...s, cursor: s.nextCursor } : s));
  };
  const backToLatest = (): void => setPageState(emptyPage(activeKey));

  // 末轮详情：命中默认展开轮次上抛的缓存时不发请求；缓存缺失才补一次。
  const detailCacheKey =
    latestTurn === undefined ? "" : `${activeKey}:${latestTurn.date}:${latestTurn.traceId}`;
  const [detailState, setDetailState] = useState<{
    key: string;
    detail: DashcamSessionDetail;
  } | null>(null);
  const cachedDetail = detailState?.key === detailCacheKey ? detailState.detail : undefined;
  const handleLastDetail = useCallback(
    (detail: DashcamSessionDetail) => setDetailState({ key: detailCacheKey, detail }),
    [detailCacheKey],
  );
  const latestDetailUrl =
    latestTurn === undefined ? null : detailUrlOf(userId, latestTurn);
  const inputDetailApi = useApi<DashcamSessionDetail>(
    view === "inputs" && cachedDetail === undefined ? latestDetailUrl : null,
  );
  const inputDetail =
    cachedDetail ??
    (inputDetailApi.dataUrl === latestDetailUrl ? inputDetailApi.data : undefined);

  // 线程接口返回后标题与下方「共 N 轮」同源，避免缓存窗口新写入造成的轻微漂移。
  const headerTotal = page.total > 0 ? page.total : conversation?.requestCount;

  return (
    <Dialog
      open={conversation !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        data-testid="thread-dialog"
        showCloseButton={false}
        className={cn(
          // 抽屉形态：右贴边全高；全屏时占满整个视口宽度并去掉左边框。
          // 两种形态都必须覆盖基类的 sm:max-w-lg，否则全屏会被压回 512px。
          "top-0 right-0 left-auto flex h-dvh max-h-none w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none p-0",
          full ? "border-l-0 sm:max-w-none" : "border-l sm:max-w-4xl",
        )}
      >
        <div className="flex items-start justify-between gap-3 border-b px-5 py-3.5">
          <div className="min-w-0">
            <DialogTitle className="text-base">
              会话线程
              {conversation === null ? null : (
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  {headerTotal} 轮
                </span>
              )}
            </DialogTitle>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              {conversation === null ? null : (
                <>
                  <span className="font-mono">{sessionKey ?? "—"}</span>
                  <span>·</span>
                  <span className="max-w-40 truncate" title={conversation.last.path}>
                    {conversation.last.path}
                  </span>
                  <span>·</span>
                  <span>{conversation.last.protocol}</span>
                  {conversation.last.harness === undefined ? null : (
                    <>
                      <span>·</span>
                      <Tag title={`客户端 harness：${conversation.last.harness}（采集侧识别）`}>
                        {conversation.last.harness}
                      </Tag>
                    </>
                  )}
                  <span>·</span>
                  <span className="tabular-nums">
                    {formatDateTimeSecond(conversation.firstEpoch)} →{" "}
                    {formatDateTimeSecond(conversation.lastEpoch)}
                  </span>
                  <span>·</span>
                  <ConversationTokenSummary
                    usage={conversation.usage}
                    turns={conversation.usageTurns}
                    protocol={conversation.last.protocol}
                  />
                  {conversation.failedCount > 0 ? (
                    <>
                      <span>·</span>
                      <Tag tone="danger">失败 {conversation.failedCount}</Tag>
                    </>
                  ) : null}
                </>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7"
              onClick={() => setFull((value) => !value)}
              aria-label={full ? "退出全屏" : "全屏显示"}
              title={full ? "退出全屏" : "全屏显示（查看长报文更方便）"}
            >
              {full ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="size-7"
              data-testid="thread-close"
              onClick={onClose}
              aria-label="关闭"
            >
              <X className="size-4" />
            </Button>
          </div>
        </div>

        <div className="flex gap-1 border-b px-5" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={view === "conversation"}
            data-testid="thread-tab-conversation"
            onClick={() => setView("conversation")}
            className={`px-3 py-2 text-xs transition-colors ${
              view === "conversation"
                ? "border-b-2 border-primary font-semibold text-foreground"
                : "border-b-2 border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            完整对话
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "inputs"}
            data-testid="thread-tab-user-inputs"
            onClick={() => setView("inputs")}
            className={`px-3 py-2 text-xs transition-colors ${
              view === "inputs"
                ? "border-b-2 border-primary font-semibold text-foreground"
                : "border-b-2 border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            用户输入
          </button>
        </div>

        {view === "conversation" ? (
          <div className="border-b px-5 py-1.5">
            <MessageFilterBar
              filter={filter}
              queryInput={keywordInput}
              onFilterChange={(patch) =>
                mutateFilterState((base) => ({ filter: { ...base.filter, ...patch } }))
              }
              onQueryInputChange={(value) => mutateFilterState(() => ({ keywordInput: value }))}
              onReset={resetFilters}
              searchPlaceholder="在已展开的轮次中搜索"
            />
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2 border-b px-5 py-1.5">
            <input
              value={inputQuery}
              onChange={(event) => setInputQueryState({ key: activeKey, value: event.target.value })}
              placeholder="搜索用户输入"
              aria-label="搜索用户输入"
              data-testid="thread-input-query"
              className="h-6 w-48 rounded-md border border-input bg-transparent px-2 text-[11px] outline-none focus-visible:border-ring"
            />
            <span className="rounded-md border px-1.5 py-0.5 text-[10px] text-muted-foreground">
              仅末轮可见
            </span>
          </div>
        )}

        <div className="flex-1 overflow-auto px-5 py-4">
          {api.loading && api.data === undefined ? (
            <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              正在定位会话轮次…
            </div>
          ) : api.error !== undefined && view === "conversation" ? (
            <div className="flex flex-col items-start gap-3 rounded-xl border border-dashed px-4 py-6 text-sm">
              <p className="text-muted-foreground">{api.error.message}</p>
              <Button type="button" size="sm" variant="outline" onClick={api.refresh}>
                <RotateCw className="mr-1 size-3.5" />
                重试
              </Button>
            </div>
          ) : turns.length === 0 ? (
            <p className="rounded-xl border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
              所选区间内没有该会话的请求。
            </p>
          ) : view === "conversation" ? (
            <div className="flex flex-col gap-2">
              <div
                data-testid="thread-turns-range"
                className="flex items-center justify-between gap-2 rounded-lg border border-dashed px-3 py-1.5 text-[11px] text-muted-foreground"
              >
                <span>
                  共 {page.total} 轮 · 已加载 {page.rangeStart}–{page.rangeEnd}
                </span>
                {page.cursor === undefined ? null : (
                  <button
                    type="button"
                    data-testid="thread-back-latest"
                    className="text-primary hover:underline"
                    onClick={backToLatest}
                  >
                    回到最新
                  </button>
                )}
              </div>
              {sortedTurns.map((turn) => (
                <TurnCard
                  key={`${turn.date}-${turn.traceId}`}
                  testId="thread-turn"
                  userId={userId}
                  turn={turn}
                  open={override[turn.index] ?? turn.index === latestIndex}
                  filter={filter}
                  highlight={keywordInput.trim()}
                  onDetail={turn.index === latestIndex ? handleLastDetail : undefined}
                  onToggle={() =>
                    setOverride(turn.index, !(override[turn.index] ?? turn.index === latestIndex))
                  }
                />
              ))}
              {page.hasOlder ? (
                <button
                  type="button"
                  data-testid="thread-load-older"
                  className="rounded-lg border border-dashed px-3 py-2 text-xs text-primary hover:bg-muted/40"
                  onClick={loadOlder}
                >
                  加载更早
                </button>
              ) : null}
            </div>
          ) : (
            <ThreadUserInputs detail={inputDetail} query={inputQuery} />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
