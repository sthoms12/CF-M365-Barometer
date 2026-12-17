import { describe, expect, it } from "vitest";
import { ingestPayloadSchema } from "../shared/contracts";
import { AI_ANALYSIS_MAX_TOKENS, MUSE_SCORER_MODEL, analysisModelInput, parseAiAnalysisResponse } from "./analysis";

const response = {
  classifications: [{ id: "evidence-1", sentiment: "positive" }],
  summary: "Community sentiment is positive.",
  positiveSignals: ["Useful improvements"],
  negativeSignals: [],
  movementDrivers: [],
};

describe("Workers AI response parsing", () => {
  it("accepts structured JSON responses", () => {
    expect(parseAiAnalysisResponse(response)).toEqual(response);
  });

  it("accepts JSON string responses and defaults omitted movementDrivers to empty", () => {
    const legacy = {
      classifications: response.classifications,
      summary: response.summary,
      positiveSignals: response.positiveSignals,
      negativeSignals: response.negativeSignals,
    };
    expect(parseAiAnalysisResponse(JSON.stringify(legacy))).toEqual(response);
  });

  it("rejects missing responses", () => {
    expect(() => parseAiAnalysisResponse(undefined)).toThrow("Workers AI returned no response");
  });

  it("requests enough tokens for 60 compact per-item classifications and movement drivers", () => {
    const evidence = Array.from({ length: 60 }, (_, index) => ({
      id: `evidence-${index}`,
      source: "reddit",
      title: "Thread title",
      excerpt: "A long user comment that must not be copied into the model output.",
      rank: index,
    }));
    const input = analysisModelInput("Microsoft 365 Copilot", evidence);

    expect(input.max_tokens).toBe(AI_ANALYSIS_MAX_TOKENS);
    expect(input.max_tokens).toBeGreaterThanOrEqual(2048);
    expect(input.max_tokens).toBeLessThanOrEqual(4096);
    expect(input.messages[0].content).toContain("only its original id and sentiment");
    expect(input.messages[0].content).toContain("evidence-59");
    expect(input.messages[0].content).toContain("first reading");
    expect(input.response_format.json_schema.schema.properties.classifications.items.properties).toEqual({
      id: { type: "string" },
      sentiment: { type: "string", enum: ["positive", "neutral", "negative"] },
    });
    expect(input.response_format.json_schema.schema.properties.movementDrivers).toEqual({
      type: "array",
      items: { type: "string" },
      maxItems: 3,
    });

    const worstCase = JSON.stringify({
      classifications: Array.from({ length: 60 }, () => ({ id: "i".repeat(120), sentiment: "negative" })),
      summary: "s".repeat(800),
      positiveSignals: Array.from({ length: 5 }, () => "p".repeat(240)),
      negativeSignals: Array.from({ length: 5 }, () => "n".repeat(240)),
      movementDrivers: Array.from({ length: 3 }, () => "d".repeat(240)),
    });
    expect(Math.ceil(worstCase.length / 4)).toBeLessThanOrEqual(AI_ANALYSIS_MAX_TOKENS);
  });

  it("includes previous snapshot context when generating delta-aware movement drivers", () => {
    const evidence = [
      { id: "e-1", source: "reddit", title: "Shared mailbox bug", excerpt: "Broken after update.", rank: 1 },
    ];
    const input = analysisModelInput("New Outlook", evidence, {
      barometerScore: 45,
      summary: "Mixed feedback on calendar speed.",
      positiveSignals: ["Faster search"],
      negativeSignals: ["Missing PST support"],
    });
    const prompt = input.messages[0].content;
    expect(prompt).toContain("Previous reading context (score 45/100):");
    expect(prompt).toContain("Mixed feedback on calendar speed.");
    expect(prompt).toContain("Missing PST support");
    expect(prompt).toContain("movementDrivers");
  });

  it("accepts optional pre-computed analysis in ingestPayloadSchema", () => {
    const base = {
      collectorVersion: "meta-muse-1",
      windowStart: "2026-12-01T00:00:00.000Z",
      windowEnd: "2026-12-17T00:00:00.000Z",
      sourceStatus: { reddit: "available" as const },
      evidence: [
        { id: "evidence-1", source: "reddit", title: "Thread", excerpt: "Helpful update.", rank: 1 },
      ],
    };

    const withoutAnalysis = ingestPayloadSchema.parse(base);
    expect(withoutAnalysis.analysis).toBeUndefined();

    const withAnalysis = ingestPayloadSchema.parse({
      ...base,
      analysis: {
        classifications: response.classifications,
        summary: response.summary,
        positiveSignals: response.positiveSignals,
        negativeSignals: response.negativeSignals,
      },
    });
    expect(withAnalysis.analysis).toEqual(response);
    expect(MUSE_SCORER_MODEL).toBe("muse");
  });
});
