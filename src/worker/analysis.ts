import { aiAnalysisSchema, type AiAnalysis, type EvidenceItem, type IngestPayload, type Sentiment } from "../shared/contracts";
import {
  calculateConfidence,
  calculateScore,
  calculateTemperature,
  calculateVolume,
  selectSampleMentions,
  sourceBreakdown,
  sourceCategory,
} from "./metrics";
import { getPreviousSnapshotContext, getProductRow, type PreviousSnapshotContext } from "./db";

type AiTextResponse = { response?: unknown };

// Workers AI defaults max_tokens to 256, which truncates JSON once classifications pass about 12 items.
// 4096 covers 60 compact {id, sentiment} labels plus the summary, signals, and movement drivers, inside the 24,000-token context window.
export const AI_ANALYSIS_MAX_TOKENS = 4096;
/** Stored as ai_model for readings classified by Muse instead of Workers AI. */
export const MUSE_SCORER_MODEL = "muse";
/** A reading is stored only when at least this many evidence items were classified. */
export const MIN_CLASSIFIED_EVIDENCE = 3;

export function parseAiAnalysisResponse(response: unknown): AiAnalysis {
  if (!response) throw new Error("Workers AI returned no response");
  return aiAnalysisSchema.parse(typeof response === "string" ? JSON.parse(response) : response);
}

export function analysisModelInput(
  productName: string,
  evidence: EvidenceItem[],
  previous?: PreviousSnapshotContext | null,
) {
  const driverInstruction = previous
    ? [
      `Previous reading context (score ${previous.barometerScore}/100):`,
      `Summary: ${previous.summary}`,
      previous.positiveSignals.length ? `Previous positive signals: ${previous.positiveSignals.join("; ")}` : "",
      previous.negativeSignals.length ? `Previous negative signals: ${previous.negativeSignals.join("; ")}` : "",
      "In movementDrivers, return 1-3 concise, concrete causes (max 240 chars each) explaining what shifted in public discussion compared to the previous reading (such as new regressions, rollout friction, licensing reactions, or fixes). Focus on admin, IT, and user impact grounded in the supplied evidence. If there is no meaningful shift, return an empty array.",
    ].filter(Boolean).join("\n")
    : "This is the first reading for this product; return an empty array for movementDrivers.";

  const prompt = [
    `Analyze public discussion sentiment about ${productName}.`,
    "Classify every supplied evidence item as positive, neutral, or negative.",
    "For classifications, return one object per item with only its original id and sentiment. Do not copy titles, excerpts, or urls.",
    "Write a factual summary under 800 characters (noting enterprise/admin or rollout impact when present in the evidence) and 3-5 concise positive and negative signals.",
    driverInstruction,
    "Return only JSON matching the requested schema. Do not invent evidence.",
    JSON.stringify(evidence),
  ].join("\n\n");

  return {
    messages: [{ role: "user" as const, content: prompt }],
    max_tokens: AI_ANALYSIS_MAX_TOKENS,
    response_format: {
      type: "json_schema" as const,
      json_schema: {
        name: "m365_barometer_analysis",
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["classifications", "summary", "positiveSignals", "negativeSignals", "movementDrivers"],
          properties: {
            classifications: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "sentiment"],
                properties: {
                  id: { type: "string" },
                  sentiment: { type: "string", enum: ["positive", "neutral", "negative"] },
                },
              },
            },
            summary: { type: "string" },
            positiveSignals: { type: "array", items: { type: "string" }, maxItems: 5 },
            negativeSignals: { type: "array", items: { type: "string" }, maxItems: 5 },
            movementDrivers: { type: "array", items: { type: "string" }, maxItems: 3 },
          },
        },
      },
    },
  };
}

async function runAi(
  env: Env,
  productName: string,
  evidence: EvidenceItem[],
  previous?: PreviousSnapshotContext | null,
): Promise<AiAnalysis> {
  const result = await env.AI.run(env.AI_MODEL, analysisModelInput(productName, evidence, previous)) as AiTextResponse;
  return parseAiAnalysisResponse(result.response);
}

export class AiScoringError extends Error {
  readonly errorCode = "AI_SCORING_FAILED" as const;

  constructor(message: string) {
    super(message);
    this.name = "AiScoringError";
  }
}

export class RunStateConflictError extends Error {
  readonly errorCode = "RUN_STATE_CONFLICT" as const;

  constructor(message: string) {
    super(message);
    this.name = "RunStateConflictError";
  }
}

export class RunNotFoundError extends Error {
  readonly errorCode = "RUN_NOT_FOUND" as const;

  constructor(message = "Analysis run not found") {
    super(message);
    this.name = "RunNotFoundError";
  }
}

export class InsufficientEvidenceError extends Error {
  readonly errorCode = "INSUFFICIENT_EVIDENCE" as const;

  constructor(message: string) {
    super(message);
    this.name = "InsufficientEvidenceError";
  }
}

/** States from which an ingest may proceed; terminal states are immutable. */
const INGESTABLE_STATUSES = ["pending", "collecting", "synthesizing"];

async function analyzeWithRetry(
  env: Env,
  productName: string,
  evidence: EvidenceItem[],
  previous?: PreviousSnapshotContext | null,
) {
  try {
    return await runAi(env, productName, evidence, previous);
  } catch (error) {
    console.warn(JSON.stringify({ event: "ai_retry", message: error instanceof Error ? error.message : "unknown" }));
    try {
      // Same max_tokens as the first call. Only the evidence list is shortened.
      return await runAi(env, productName, evidence.slice(0, 30), previous);
    } catch (retryError) {
      const message = retryError instanceof Error ? retryError.message : "AI scoring failed";
      throw new AiScoringError(message || "AI scoring failed");
    }
  }
}

export async function ingestAnalysis(
  env: Env,
  runId: string,
  payload: IngestPayload,
): Promise<{ snapshotId: string; score: number }> {
  const run = await env.DB.prepare(`
    SELECT id, product_id, status FROM analysis_runs WHERE id = ?
  `).bind(runId).first<{ id: string; product_id: string; status: string }>();
  if (!run) throw new RunNotFoundError();

  const completed = await env.DB.prepare(
    "SELECT id, barometer_score FROM sentiment_snapshots WHERE analysis_run_id = ?",
  ).bind(runId).first<{ id: string; barometer_score: number }>();
  if (completed) return { snapshotId: completed.id, score: completed.barometer_score };

  // A failed or timed-out run must stay failed: without this gate a late
  // ingest would resurrect it, publish a snapshot, and erase its error record.
  if (!INGESTABLE_STATUSES.includes(run.status)) {
    throw new RunStateConflictError(`Analysis run is ${run.status} and cannot be ingested`);
  }

  const product = await getProductRow(env.DB, run.product_id);
  if (!product) throw new Error("Product not found");
  const transition = await env.DB.prepare(`
    UPDATE analysis_runs SET status = 'synthesizing'
    WHERE id = ? AND status IN ('pending', 'collecting', 'synthesizing')
  `).bind(runId).run();
  if (transition.meta?.changes === 0) {
    throw new RunStateConflictError("Analysis run changed state before ingest could start");
  }

  const previous = await getPreviousSnapshotContext(env.DB, product.id);
  const ai = payload.analysis ?? (await analyzeWithRetry(env, product.name, payload.evidence, previous));
  const sentimentById = new Map(ai.classifications.map((item) => [item.id, item.sentiment]));
  const classified = payload.evidence
    .filter((item) => sentimentById.has(item.id))
    .map((item) => ({ ...item, sentiment: sentimentById.get(item.id) as Sentiment }));
  if (classified.length < MIN_CLASSIFIED_EVIDENCE) {
    throw new InsufficientEvidenceError(
      `Classified ${classified.length} evidence items; at least ${MIN_CLASSIFIED_EVIDENCE} are required`,
    );
  }

  const score = calculateScore(classified.map((item) => item.sentiment));
  const momentum = previous === null ? 0 : score - previous.barometerScore;
  const movementDrivers = previous === null ? [] : ai.movementDrivers;
  const breakdown = sourceBreakdown(classified);
  const categoryCount = Object.values(breakdown).filter((count) => count > 0).length;
  const failedSources = Object.values(payload.sourceStatus).filter((status) => status === "failed").length;
  const samples = selectSampleMentions(classified);
  const snapshotId = crypto.randomUUID();
  const now = new Date().toISOString();

  // The completing batch is ordered so the run completion lands first and
  // every following write is guarded on it: if a /fail or cron timeout moved
  // the run out of 'synthesizing' while AI scoring was in flight, the
  // completion UPDATE matches nothing and the snapshot, mentions, and product
  // schedule writes are all suppressed instead of resurrecting the run.
  const completedByThisBatch = `
    EXISTS (
      SELECT 1 FROM analysis_runs
      WHERE id = ? AND status = 'completed' AND completed_at = ?
    )
  `;
  const statements = [
    env.DB.prepare(`
      UPDATE analysis_runs SET status = 'completed', completed_at = ?, collector_version = ?,
        raw_evidence_count = ?, source_status_json = ?, error_code = NULL, error_message = NULL
      WHERE id = ? AND status = 'synthesizing'
    `).bind(now, payload.collectorVersion, payload.evidence.length, JSON.stringify(payload.sourceStatus), runId),
    env.DB.prepare(`
      INSERT INTO sentiment_snapshots (
        id, product_id, analysis_run_id, analyzed_at, window_start, window_end,
        barometer_score, temperature, momentum, confidence, discussion_volume,
        summary, positive_signals_json, negative_signals_json, movement_drivers_json,
        source_breakdown_json, source_status_json, classified_evidence_count, ai_model
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ${completedByThisBatch}
    `).bind(
      snapshotId, product.id, runId, now, payload.windowStart, payload.windowEnd,
      score, calculateTemperature(score, momentum), momentum,
      calculateConfidence(classified.length, categoryCount, failedSources),
      calculateVolume(classified.length), ai.summary, JSON.stringify(ai.positiveSignals),
      JSON.stringify(ai.negativeSignals), JSON.stringify(movementDrivers),
      JSON.stringify(breakdown), JSON.stringify(payload.sourceStatus),
      classified.length, payload.analysis ? MUSE_SCORER_MODEL : env.AI_MODEL,
      runId, now,
    ),
    ...samples.map((item, index) => env.DB.prepare(`
      INSERT INTO source_mentions (
        id, snapshot_id, source_type, source_title, source_url, sentiment,
        excerpt, published_at, source_rank
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM sentiment_snapshots WHERE id = ?)
    `).bind(
      crypto.randomUUID(), snapshotId, sourceCategory(item.source), item.title,
      item.url ?? null, item.sentiment, item.excerpt.slice(0, 500), item.publishedAt ?? null, index + 1,
      snapshotId,
    )),
    env.DB.prepare(`
      UPDATE products SET last_analyzed_at = ?, next_analysis_at = datetime(?, '+7 days'),
        updated_at = ?
      WHERE id = ? AND ${completedByThisBatch}
    `).bind(now, now, now, product.id, runId, now),
  ];

  await env.DB.batch(statements);

  // If the guarded completion did not take effect, the batch wrote nothing;
  // surface the lost race instead of reporting a snapshot that does not exist.
  const settled = await env.DB.prepare(
    "SELECT status, completed_at FROM analysis_runs WHERE id = ?",
  ).bind(runId).first<{ status: string; completed_at: string | null }>();
  if (!settled || settled.status !== "completed" || settled.completed_at !== now) {
    throw new RunStateConflictError("Analysis run changed state while ingest was in flight");
  }
  return { snapshotId, score };
}
