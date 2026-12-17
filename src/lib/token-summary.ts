/**
 * Token 有效口径：把「新输入 / 缓存读 / 缓存写 / 输出」归一为展示用的有效值与命中率。
 *
 * 语义族依据 docs/db-schema-notes.md §3.7 实测：
 * - Anthropic（`input_tokens`）：缓存读写是独立字段，有效输入 = 输入 + 缓存读 + 缓存写；
 * - OpenAI（`prompt_tokens`）：缓存读是输入的子集，有效输入 = 输入，不重复相加。
 *
 * 路径可能被网关转换，故按字段再做一道防御：缓存命中超过输入、或出现缓存写字段时，
 * 一律按 Anthropic 独立语义处理——OpenAI 语义下缓存不可能超过 prompt_tokens。
 *
 * 缺失口径：输入 / 输出字段缺失时对应有效值为 undefined（界面显示 `—`），
 * 不把「未知」当 0；缓存字段缺省按 0（沿用既有 TokenPair 展示惯例）。
 */
export interface UsageForSummary {
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
}

export interface EffectiveUsage {
  /** 原始输入（不含独立缓存），用于 tooltip 展示「新输入」 */
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  /** 有效输入：Anthropic 语义含缓存读写，OpenAI 语义等于原始输入 */
  effectiveInputTokens: number | undefined;
  /** 有效总计 = 有效输入 + 输出 */
  effectiveTotalTokens: number | undefined;
  cachedTokens: number;
  cacheWriteTokens: number;
  /** 缓存是否独立于输入（Anthropic 语义） */
  cacheOutsidePrompt: boolean;
  /** 缓存命中率 = 缓存读 / 有效输入，截断到 0–1；分母未知或为 0 时 undefined */
  cacheHitRate: number | undefined;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value > 1 ? 1 : value;
}

export function computeEffectiveUsage(
  usage: UsageForSummary | undefined,
  protocol: string | undefined,
): EffectiveUsage | undefined {
  if (usage === undefined) return undefined;

  const inputTokens = usage.promptTokens;
  const outputTokens = usage.completionTokens;
  const cachedTokens = usage.cachedTokens ?? 0;
  const cacheWriteTokens = usage.cacheWriteTokens ?? 0;

  // 协议为主，字段证据兜底：缓存 > 输入、或存在缓存写，只可能是独立语义。
  const cacheOutsidePrompt =
    protocol === "anthropic-messages" ||
    (inputTokens !== undefined && cachedTokens > inputTokens) ||
    cacheWriteTokens > 0;

  const effectiveInputTokens =
    inputTokens === undefined
      ? undefined
      : inputTokens + (cacheOutsidePrompt ? cachedTokens + cacheWriteTokens : 0);
  const effectiveTotalTokens =
    effectiveInputTokens === undefined || outputTokens === undefined
      ? undefined
      : effectiveInputTokens + outputTokens;
  const cacheHitRate =
    effectiveInputTokens === undefined || effectiveInputTokens <= 0
      ? undefined
      : clamp01(cachedTokens / effectiveInputTokens);

  return {
    inputTokens,
    outputTokens,
    effectiveInputTokens,
    effectiveTotalTokens,
    cachedTokens,
    cacheWriteTokens,
    cacheOutsidePrompt,
    cacheHitRate,
  };
}
