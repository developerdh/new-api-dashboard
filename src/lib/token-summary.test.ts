import { describe, expect, it } from "vitest";

import { computeEffectiveUsage } from "./token-summary";

describe("computeEffectiveUsage", () => {
  it("anthropic-messages：有效输入含缓存读写，总计 = 有效输入 + 输出", () => {
    const result = computeEffectiveUsage(
      { promptTokens: 100, completionTokens: 50, cachedTokens: 400, cacheWriteTokens: 20 },
      "anthropic-messages",
    );
    expect(result).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      effectiveInputTokens: 520,
      effectiveTotalTokens: 570,
      cacheOutsidePrompt: true,
      cacheHitRate: 400 / 520,
    });
  });

  it("openai-chat：缓存是输入子集，不重复相加", () => {
    const result = computeEffectiveUsage(
      { promptTokens: 1000, completionTokens: 50, cachedTokens: 600 },
      "openai-chat",
    );
    expect(result).toMatchObject({
      effectiveInputTokens: 1000,
      effectiveTotalTokens: 1050,
      cacheOutsidePrompt: false,
      cacheHitRate: 0.6,
    });
  });

  it("responses：走 openai 语义", () => {
    const result = computeEffectiveUsage(
      { promptTokens: 300, completionTokens: 20, cachedTokens: 250 },
      "openai-responses",
    );
    expect(result?.effectiveInputTokens).toBe(300);
    expect(result?.cacheOutsidePrompt).toBe(false);
  });

  it("字段防御：unknown 协议下缓存 > 输入，判为独立语义", () => {
    const result = computeEffectiveUsage(
      { promptTokens: 100, completionTokens: 50, cachedTokens: 400 },
      undefined,
    );
    expect(result?.cacheOutsidePrompt).toBe(true);
    expect(result?.effectiveInputTokens).toBe(500);
  });

  it("字段防御：有缓存写即判为独立语义", () => {
    const result = computeEffectiveUsage(
      { promptTokens: 100, completionTokens: 50, cachedTokens: 40, cacheWriteTokens: 10 },
      "openai-chat",
    );
    expect(result?.cacheOutsidePrompt).toBe(true);
    expect(result?.effectiveInputTokens).toBe(150);
  });

  it("字段缺失：输入/输出 undefined → 对应有效值 undefined，不显示 0", () => {
    const noInput = computeEffectiveUsage(
      { completionTokens: 50, cachedTokens: 10 },
      "anthropic-messages",
    );
    expect(noInput?.effectiveInputTokens).toBeUndefined();
    expect(noInput?.effectiveTotalTokens).toBeUndefined();
    expect(noInput?.cacheHitRate).toBeUndefined();

    const noOutput = computeEffectiveUsage({ promptTokens: 100 }, "openai-chat");
    expect(noOutput?.effectiveTotalTokens).toBeUndefined();
  });

  it("缓存命中率基于有效输入，分母为 0 时 undefined", () => {
    const dirty = computeEffectiveUsage(
      { promptTokens: 100, completionTokens: 10, cachedTokens: 200 },
      "openai-chat",
    );
    expect(dirty?.cacheOutsidePrompt).toBe(true);
    expect(dirty?.effectiveInputTokens).toBe(300);
    expect(dirty?.cacheHitRate).toBe(200 / 300);

    const zero = computeEffectiveUsage(
      { promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
      "openai-chat",
    );
    expect(zero?.cacheHitRate).toBeUndefined();
  });

  it("usage 缺失 → undefined", () => {
    expect(computeEffectiveUsage(undefined, "anthropic-messages")).toBeUndefined();
  });
});
