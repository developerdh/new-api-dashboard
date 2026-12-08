/**
 * CSV 导出服务（方案 §4、§9.2）。
 *
 * 原则：只调用既有 query / service 函数（与页面同一缓存 key 与 SQL 口径），禁止新写聚合 SQL。
 * 数据集：
 * - usersRanking  → 用户消耗排行（userId/昵称/账号/quota/token/请求数）
 * - trend         → 全局趋势桶序列（桶起点/标签/消耗/Token/请求数）
 * - modelsRanking → 模型消耗排行（模型/消耗/Token/请求数/单次平均成本）
 * - modelsTrend   → 模型 × 桶明细（消耗分布卡数据：桶起点/标签/模型/消耗/Token/请求数；可选 userId）
 * - userModels    → 单用户模型分布（模型/消耗/Token 拆分/占比，必须带 userId）
 *
 * CSV：UTF-8 BOM（Excel 兼容）、引号/逗号/换行转义、中文表头、数值列一律输出纯数字
 * （单位写在表头，Excel 可直接排序/求和）、桶起点→东八区 ISO 风格、流式输出。
 */
import { formatDateTimeIso, QUOTA_PER_USD } from "@/lib/format";
import { cacheKey } from "@/server/cache";
import {
  QueryValidationError,
  SCOPE_TTL_MS,
  cachedQuery,
  normalizeQueryParams,
  type Granularity,
  type QueryParams,
} from "@/server/queries/common";
import {
  MODEL_RANKING_MAX_LIMIT,
  modelTrendKeyPart,
  runModelRankingQuery,
  runModelTrendQuery,
  type ModelRankingRow,
  type ModelTrendSeries,
} from "@/server/queries/model";
import { runUserModelsQuery, type UserModelRow, type UserRankingRow } from "@/server/queries/user";
import { MAX_TREND_BUCKETS, trendBuckets } from "@/server/queries/trend";
import type { TrendPoint } from "@/server/queries/trend";
import { getTrend, getUserRanking } from "@/server/services/stats.service";

export const EXPORT_DATASETS = [
  "usersRanking",
  "trend",
  "modelsRanking",
  "modelsTrend",
  "userModels",
] as const;

export type ExportDataset = (typeof EXPORT_DATASETS)[number];

export interface ExportRequest {
  dataset: ExportDataset;
  params: QueryParams;
  granularity: Granularity;
}

export interface ExportPayload {
  filename: string;
  headers: Record<string, string>;
  stream: ReadableStream<Uint8Array>;
}

/** UTF-8 BOM：Excel 打开中文 CSV 不乱码。 */
export const CSV_BOM = "\uFEFF";

const EXPORT_HEADERS: Record<ExportDataset, readonly string[]> = {
  usersRanking: ["用户ID", "显示名称", "用户名", "消耗额度($)", "消耗Token", "请求次数"],
  trend: [
    "桶起点",
    "桶标签",
    "消耗额度($)",
    "消耗Token",
    "输入Token",
    "输出Token",
    "请求次数",
  ],
  modelsRanking: ["模型", "消耗额度($)", "消耗Token", "请求次数", "单次平均成本($)"],
  modelsTrend: [
    "桶起点",
    "桶标签",
    "模型",
    "消耗额度($)",
    "消耗Token",
    "输入Token",
    "输出Token",
    "请求次数",
  ],
  userModels: [
    "模型",
    "消耗额度($)",
    "消耗Token",
    "输入Token",
    "输出Token",
    "输入占比(%)",
    "输出占比(%)",
  ],
};

/** 导出数值：非有限值用 —；否则输出纯数字（不加千分位/单位/货币符号），Excel 可直接排序求和。 */
function csvNumber(value: number): number | string {
  return Number.isFinite(value) ? value : "—";
}

/** 额度 → 美元数值（表头已标 $），保留 6 位小数避免极小值被舍为 0。 */
function csvQuota(quota: number): number | string {
  return csvNumber(Number((quota / QUOTA_PER_USD).toFixed(6)));
}

/** 比例 → 百分数数值（表头已标 %），保留 2 位小数。 */
function csvPercent(share: number): number | string {
  return csvNumber(Number((share * 100).toFixed(2)));
}

/** 是否需要在 CSV 中转义（含引号/逗号/换行）。 */
const CSV_QUOTE_PATTERN = /[",\r\n]/;

/** 纯数字（含负数/小数/科学计数）：保持原样，避免负数被公式防护破坏。 */
const CSV_NUMBER_PATTERN = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

/**
 * 公式注入防护（OWASP CSV Injection）：Excel/WPS 会把以 `=`、`+`、`-`、`@`、Tab 开头
 * 的单元格当公式/宏执行（如 `=HYPERLINK(...)`、DDE）。命中且不是纯数字时前置 `'`
 * 使其按文本处理。
 */
const CSV_FORMULA_PATTERN = /^[=+\-@\t]/;

export function escapeCsvField(value: unknown): string {
  let text = value === null || value === undefined ? "" : String(value);
  if (CSV_FORMULA_PATTERN.test(text) && !CSV_NUMBER_PATTERN.test(text)) {
    text = `'${text}`;
  }
  if (!CSV_QUOTE_PATTERN.test(text)) return text;
  return `"${text.replaceAll('"', '""')}"`;
}

export function toCsvLine(fields: readonly unknown[]): string {
  return fields.map(escapeCsvField).join(",");
}

/** 行数据 → CSV 流（首块 = BOM + 表头；之后按 100 行分块）。 */
export function csvStream(
  header: readonly string[],
  rows: readonly unknown[][],
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`${CSV_BOM}${toCsvLine(header)}\r\n`));
    },
    pull(controller) {
      const batch = rows.slice(index, index + 100);
      index += batch.length;
      if (batch.length === 0) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(batch.map((row) => `${toCsvLine(row)}\r\n`).join("")));
    },
  });
}

export function exportFilename(dataset: ExportDataset, start: number, end: number): string {
  return `dashboard-${dataset}-${start}-${end}.csv`;
}

function csvPayload(
  dataset: ExportDataset,
  params: Pick<QueryParams, "start" | "end">,
  rows: readonly unknown[][],
): ExportPayload {
  const filename = exportFilename(dataset, params.start, params.end);
  return {
    filename,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${filename}"`,
      "cache-control": "no-store",
    },
    stream: csvStream(EXPORT_HEADERS[dataset], rows),
  };
}

/** 行映射（导出为可计算数值，单位见中文表头；口径与页面展示一致）。 */
export function rowsForUsersRanking(rows: UserRankingRow[]): unknown[][] {
  return rows.map((row) => [
    row.userId,
    row.displayName ?? "",
    row.username,
    csvQuota(row.totalQuota),
    csvNumber(row.totalTokens),
    csvNumber(row.requestCount),
  ]);
}

export function rowsForTrend(points: TrendPoint[]): unknown[][] {
  return points.map((point) => [
    formatDateTimeIso(point.bucketStart),
    point.label,
    csvQuota(point.totalQuota),
    csvNumber(point.totalTokens),
    csvNumber(point.promptTokens),
    csvNumber(point.completionTokens),
    csvNumber(point.requestCount),
  ]);
}

export function rowsForModelsRanking(rows: ModelRankingRow[]): unknown[][] {
  return rows.map((row) => [
    row.modelName,
    csvQuota(row.totalQuota),
    csvNumber(row.totalTokens),
    csvNumber(row.requestCount),
    csvQuota(row.avgCost),
  ]);
}

/** 模型 × 桶明细：每模型每桶一行（与消耗分布卡同源序列，空桶含 0 值便于透视）。 */
export function rowsForModelsTrend(series: ModelTrendSeries[]): unknown[][] {
  return series.flatMap((model) =>
    model.points.map((point) => [
      formatDateTimeIso(point.bucketStart),
      point.label,
      model.modelName,
      csvQuota(point.totalQuota),
      csvNumber(point.totalTokens),
      csvNumber(point.promptTokens),
      csvNumber(point.completionTokens),
      csvNumber(point.requestCount),
    ]),
  );
}

export function rowsForUserModels(rows: UserModelRow[]): unknown[][] {
  return rows.map((row) => [
    row.modelName,
    csvQuota(row.totalQuota),
    csvNumber(row.totalTokens),
    csvNumber(row.promptTokens),
    csvNumber(row.completionTokens),
    csvPercent(row.promptShare),
    csvPercent(row.completionShare),
  ]);
}

/**
 * 解析导出参数：dataset 必填且在枚举内；其余参数复用公共 schema。
 * - userModels 必须带 userId（防全库导出）；
 * - usersRanking / modelsRanking 的 limit 上限 100。
 */
export function resolveExportRequest(searchParams: URLSearchParams): ExportRequest {
  const rawDataset = searchParams.get("dataset");
  if (rawDataset === null || !EXPORT_DATASETS.includes(rawDataset as ExportDataset)) {
    throw new QueryValidationError([
      {
        path: "dataset",
        message: `dataset 必须是 ${EXPORT_DATASETS.join(" / ")}`,
      },
    ]);
  }
  const dataset = rawDataset as ExportDataset;
  const params = normalizeQueryParams(searchParams);
  const granularity = params.granularity ?? "day";

  if (dataset === "userModels" && params.userId === undefined) {
    throw new QueryValidationError([{ path: "userId", message: "userModels 导出必须指定 userId" }]);
  }
  if (
    (dataset === "usersRanking" || dataset === "modelsRanking") &&
    params.limit > MODEL_RANKING_MAX_LIMIT
  ) {
    throw new QueryValidationError([
      { path: "limit", message: `导出 limit 上限 ${MODEL_RANKING_MAX_LIMIT}` },
    ]);
  }

  return { dataset, params, granularity };
}

/** 构建导出响应内容（数据走既有 service/query 与缓存 key，保证与页面同口径）。 */
export async function buildCsvExport(request: ExportRequest): Promise<ExportPayload> {
  const { dataset, params, granularity } = request;
  const range = { start: params.start, end: params.end };

  switch (dataset) {
    case "usersRanking": {
      const { data } = await getUserRanking(params);
      return csvPayload(dataset, params, rowsForUsersRanking(data.rows));
    }
    case "trend": {
      const { data } = await getTrend({
        params: { ...params, granularity },
        compare: "none",
      });
      return csvPayload(dataset, params, rowsForTrend(data.points));
    }
    case "modelsRanking": {
      const key = `${cacheKey("modelDist", range)}:limit=${params.limit}`;
      const { data } = await cachedQuery(key, SCOPE_TTL_MS.usersRanking, () =>
        runModelRankingQuery(range, params.limit),
      );
      return csvPayload(dataset, params, rowsForModelsRanking(data));
    }
    case "modelsTrend": {
      // 与 /api/models/trend 路由同校验：桶数超上限直接 400，避免导出静默截断
      const buckets = trendBuckets(range.start, range.end, granularity);
      if (buckets.length > MAX_TREND_BUCKETS) {
        throw new QueryValidationError([
          {
            path: "range",
            message: `桶数超过上限 ${MAX_TREND_BUCKETS}，请缩小范围或改用更粗粒度`,
          },
        ]);
      }
      // 与路由同 key 同 TTL（缺省 Top 10 模型；userId 可选限定单用户）
      const key = `${cacheKey("modelDist", {
        start: params.start,
        end: params.end,
        granularity,
        userId: params.userId,
      })}:models=${modelTrendKeyPart(undefined)}`;
      const { data } = await cachedQuery(key, SCOPE_TTL_MS.modelDist, () =>
        runModelTrendQuery(range, granularity, undefined, params.userId),
      );
      return csvPayload(dataset, params, rowsForModelsTrend(data.series));
    }
    case "userModels": {
      const userId = params.userId as number;
      const key = cacheKey("modelDist", { ...range, userId });
      const { data } = await cachedQuery(key, SCOPE_TTL_MS.modelDist, () =>
        runUserModelsQuery(userId, range),
      );
      return csvPayload(dataset, params, rowsForUserModels(data.models));
    }
  }
}
