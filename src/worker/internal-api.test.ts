import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { runScheduledMonitoring } from "./automation";
import worker from "./index";

const TOKEN = "ingest-test-token";

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE products (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  analysis_query TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  source_config_json TEXT NOT NULL DEFAULT '{}',
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  lifecycle_status TEXT NOT NULL DEFAULT 'active'
    CHECK (lifecycle_status IN ('draft', 'ready', 'active', 'archived')),
  next_analysis_at TEXT,
  last_analyzed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE analysis_runs (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  request_key TEXT NOT NULL UNIQUE,
  trigger_type TEXT NOT NULL CHECK (
    trigger_type IN ('scheduled', 'admin_product', 'admin_all')
  ),
  status TEXT NOT NULL CHECK (
    status IN ('pending', 'dispatched', 'collecting', 'synthesizing', 'completed', 'failed')
  ),
  requested_at TEXT NOT NULL,
  dispatched_at TEXT,
  started_at TEXT,
  completed_at TEXT,
  github_run_url TEXT,
  collector_version TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  raw_evidence_count INTEGER NOT NULL DEFAULT 0,
  source_status_json TEXT NOT NULL DEFAULT '{}',
  error_code TEXT,
  error_message TEXT
);

CREATE TABLE sentiment_snapshots (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id),
  analysis_run_id TEXT NOT NULL UNIQUE REFERENCES analysis_runs(id),
  analyzed_at TEXT NOT NULL,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  barometer_score INTEGER NOT NULL CHECK (barometer_score BETWEEN 0 AND 100),
  temperature TEXT NOT NULL CHECK (
    temperature IN ('Hot', 'Warming', 'Stable', 'Cooling', 'Cold')
  ),
  momentum INTEGER NOT NULL,
  confidence TEXT NOT NULL CHECK (
    confidence IN ('Very High', 'High', 'Medium', 'Low')
  ),
  discussion_volume TEXT NOT NULL CHECK (
    discussion_volume IN ('Very High', 'High', 'Medium', 'Low')
  ),
  summary TEXT NOT NULL,
  positive_signals_json TEXT NOT NULL,
  negative_signals_json TEXT NOT NULL,
  movement_drivers_json TEXT NOT NULL DEFAULT '[]',
  source_breakdown_json TEXT NOT NULL,
  source_status_json TEXT NOT NULL,
  classified_evidence_count INTEGER NOT NULL,
  ai_model TEXT NOT NULL
);

CREATE TABLE product_announcements (
  product_id TEXT PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  as_of TEXT NOT NULL,
  message_center_count INTEGER,
  roadmap_count INTEGER,
  roadmap_status_json TEXT,
  collected_at TEXT NOT NULL
);

CREATE TABLE source_mentions (
  id TEXT PRIMARY KEY,
  snapshot_id TEXT NOT NULL REFERENCES sentiment_snapshots(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL,
  source_title TEXT NOT NULL,
  source_url TEXT,
  sentiment TEXT NOT NULL CHECK (
    sentiment IN ('positive', 'neutral', 'negative')
  ),
  excerpt TEXT NOT NULL,
  published_at TEXT,
  source_rank INTEGER NOT NULL
);

CREATE TABLE signals (
  id TEXT PRIMARY KEY,
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  week TEXT NOT NULL,
  source TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('supply', 'demand')),
  value REAL NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  collected_at TEXT NOT NULL,
  UNIQUE (product_id, week, source)
);
`;

type ProductSeed = {
  id: string;
  slug: string;
  name: string;
  isActive?: number;
  lifecycle?: string;
  nextAnalysisAt?: string | null;
};

function createDatabase() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SCHEMA);

  const statement = (sql: string, params: SQLInputValue[] = []) => ({
    bind(...values: SQLInputValue[]) {
      return statement(sql, values);
    },
    async first<T>() {
      const row = sqlite.prepare(sql).get(...params) as T | undefined;
      return row ?? null;
    },
    async all<T>() {
      return { results: sqlite.prepare(sql).all(...params) as T[] };
    },
    async run() {
      sqlite.prepare(sql).run(...params);
      return { success: true };
    },
  });

  const db = {
    prepare(sql: string) {
      return statement(sql);
    },
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const entry of statements) results.push(await entry.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };

  return { sqlite, db: db as unknown as D1Database };
}

function insertProduct(sqlite: DatabaseSync, product: ProductSeed) {
  sqlite.prepare(`
    INSERT INTO products (
      id, slug, name, description, analysis_query, aliases_json, source_config_json,
      is_active, lifecycle_status, next_analysis_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
  `).run(
    product.id,
    product.slug,
    product.name,
    `${product.name} description`,
    `${product.name} query`,
    JSON.stringify([`${product.name} alias`]),
    JSON.stringify({ subreddits: ["Microsoft365"] }),
    product.isActive ?? 1,
    product.lifecycle ?? "active",
    product.nextAnalysisAt === undefined ? "2020-01-01 00:00:00" : product.nextAnalysisAt,
  );
}

function seedCatalog(sqlite: DatabaseSync) {
  insertProduct(sqlite, { id: "prod-null", slug: "never-scheduled", name: "Never Scheduled", nextAnalysisAt: null });
  insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due", nextAnalysisAt: "2020-01-01 00:00:00" });
  insertProduct(sqlite, { id: "prod-newer", slug: "newer-due", name: "Newer Due", nextAnalysisAt: "2020-06-01 00:00:00" });
  insertProduct(sqlite, { id: "prod-future", slug: "future-product", name: "Future Product", nextAnalysisAt: "2999-01-01 00:00:00" });
  insertProduct(sqlite, {
    id: "prod-draft", slug: "draft-product", name: "Draft Product", lifecycle: "draft", nextAnalysisAt: "2020-01-01 00:00:00",
  });
  insertProduct(sqlite, {
    id: "prod-archived", slug: "archived-product", name: "Archived Product",
    isActive: 0, lifecycle: "archived", nextAnalysisAt: "2020-01-01 00:00:00",
  });
  insertProduct(sqlite, {
    id: "prod-inactive", slug: "inactive-product", name: "Inactive Product", isActive: 0, nextAnalysisAt: "2020-01-01 00:00:00",
  });
}

function createEnv(db: D1Database, ai?: () => Promise<unknown> | unknown): Env {
  return {
    DB: db,
    INGEST_TOKEN: TOKEN,
    AI_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    ASSETS: {} as Fetcher,
    ANALYTICS: {} as Fetcher,
    AI: { run: async () => (ai ? ai() : { response: null }) } as unknown as Env["AI"],
    PUBLIC_API_RATE_LIMITER: { limit: async () => ({ success: true }) },
  } as Env;
}

async function api(env: Env, path: string, init: RequestInit = {}, token: string | null = TOKEN) {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return worker.fetch(new Request(`http://localhost${path}`, { ...init, headers }), env);
}

async function runCron(env: Env) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("signal fetch disabled in cron test");
  };
  let pending: Promise<void> = Promise.resolve();
  try {
    await worker.scheduled(
      { cron: "15 6 * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
      env,
      {
        waitUntil(promise: Promise<void>) { pending = promise; },
        passThroughOnException() {},
        props: {},
      } as ExecutionContext,
    );
    await pending;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function productRow(sqlite: DatabaseSync, id: string) {
  return sqlite.prepare(`
    SELECT next_analysis_at AS nextAnalysisAt,
      next_analysis_at >= datetime('now', '+23 hours')
        AND next_analysis_at < datetime('now', '+25 hours') AS deferredDay,
      next_analysis_at >= datetime('now', '+6 days')
        AND next_analysis_at < datetime('now', '+8 days') AS deferredWeek
    FROM products WHERE id = ?
  `).get(id) as { nextAnalysisAt: string | null; deferredDay: number; deferredWeek: number };
}

function runRow(sqlite: DatabaseSync, id: string) {
  return sqlite.prepare(`
    SELECT status, trigger_type AS triggerType, error_code AS errorCode, error_message AS errorMessage
    FROM analysis_runs WHERE id = ?
  `).get(id) as { status: string; triggerType: string; errorCode: string | null; errorMessage: string | null };
}

const evidence = [
  { id: "1", source: "reddit", title: "Useful", excerpt: "It helped.", rank: 1 },
  { id: "2", source: "reddit", title: "Fine", excerpt: "It works.", rank: 2 },
  { id: "3", source: "hackernews", title: "Slow", excerpt: "It stalled.", rank: 3 },
];

const ingestBody = {
  collectorVersion: "bot-1",
  windowStart: "2026-09-01T00:00:00.000Z",
  windowEnd: "2026-10-01T00:00:00.000Z",
  sourceStatus: { reddit: "available", hackernews: "available" },
  evidence,
};

const aiAnalysis = {
  classifications: [
    { id: "1", sentiment: "positive" },
    { id: "2", sentiment: "neutral" },
    { id: "3", sentiment: "negative" },
  ],
  summary: "Mixed recent discussion.",
  positiveSignals: ["Useful"],
  negativeSignals: ["Slow"],
};

describe("internal analysis bot API", () => {
  it("requires the ingest token", async () => {
    const { db } = createDatabase();
    const env = createEnv(db);
    expect((await api(env, "/api/internal/analysis-runs/due", {}, null)).status).toBe(401);
    expect((await api(env, "/api/internal/analysis-runs", { method: "POST" }, "wrong")).status).toBe(401);
  });

  it("lists due active products oldest first and claims the oldest", async () => {
    const { sqlite, db } = createDatabase();
    seedCatalog(sqlite);
    const env = createEnv(db);

    const due = await api(env, "/api/internal/analysis-runs/due");
    expect(due.status).toBe(200);
    expect(await due.json()).toEqual({ slugs: ["never-scheduled", "oldest-due", "newer-due"] });

    const created = await api(env, "/api/internal/analysis-runs", { method: "POST" });
    expect(created.status).toBe(200);
    const body = await created.json() as { runId: string; context: { runId: string; product: { id: string; name: string } } };
    expect(body.context.product).toMatchObject({ id: "prod-null", name: "Never Scheduled" });
    expect(body.context.runId).toBe(body.runId);
    expect(runRow(sqlite, body.runId)).toMatchObject({ status: "pending", triggerType: "scheduled" });

    const context = await api(env, `/api/internal/analysis-runs/${body.runId}/context`);
    expect(await context.json()).toEqual(body.context);

    const draft = await api(env, "/api/internal/analysis-runs", {
      method: "POST",
      body: JSON.stringify({ productSlug: "draft-product" }),
    });
    expect(draft.status).toBe(404);
  });

  it("creates a run for an explicit slug and returns 204 when nothing is due", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, {
      id: "prod-future", slug: "future-product", name: "Future Product", nextAnalysisAt: "2999-01-01 00:00:00",
    });
    const env = createEnv(db);

    const empty = await api(env, "/api/internal/analysis-runs", { method: "POST", body: "{}" });
    expect(empty.status).toBe(204);
    expect(await empty.text()).toBe("");

    const created = await api(env, "/api/internal/analysis-runs", {
      method: "POST",
      body: JSON.stringify({ productSlug: "future-product" }),
    });
    expect(created.status).toBe(200);
    const body = await created.json() as { context: { product: { slug?: string; name: string }; subreddits: string[] } };
    expect(body.context.product.name).toBe("Future Product");
    expect(body.context.subreddits).toEqual(["Microsoft365"]);

    const missing = await api(env, "/api/internal/analysis-runs", {
      method: "POST",
      body: JSON.stringify({ productSlug: "archived-product" }),
    });
    expect(missing.status).toBe(404);
  });

  it("starts, ingests, and schedules the next analysis seven days out", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due" });
    const env = createEnv(db, async () => ({ response: aiAnalysis }));

    const created = await api(env, "/api/internal/analysis-runs", { method: "POST", body: "{}" });
    const { runId } = await created.json() as { runId: string };
    expect((await api(env, `/api/internal/analysis-runs/${runId}/start`, { method: "POST", body: "{}" })).status).toBe(200);
    expect(runRow(sqlite, runId).status).toBe("collecting");

    const ingested = await api(env, `/api/internal/analysis-runs/${runId}/ingest`, {
      method: "POST",
      body: JSON.stringify(ingestBody),
    });
    expect(ingested.status).toBe(200);
    const result = await ingested.json() as { snapshotId: string; score: number };
    expect(result.snapshotId).toEqual(expect.any(String));
    expect(result.score).toBe(50);
    expect(runRow(sqlite, runId).status).toBe("completed");
    expect(productRow(sqlite, "prod-old").deferredWeek).toBe(1);
    const snapshot = sqlite.prepare(
      "SELECT ai_model AS aiModel FROM sentiment_snapshots WHERE id = ?",
    ).get(result.snapshotId) as { aiModel: string };
    expect(snapshot.aiModel).toBe(env.AI_MODEL);
  });

  it("uses supplied analysis without calling Workers AI and stores ai_model as muse", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due" });
    const env = createEnv(db, async () => {
      throw new Error("env.AI.run must not be called when analysis is supplied");
    });

    const created = await api(env, "/api/internal/analysis-runs", { method: "POST", body: "{}" });
    const { runId } = await created.json() as { runId: string };
    expect((await api(env, `/api/internal/analysis-runs/${runId}/start`, { method: "POST", body: "{}" })).status).toBe(200);

    const ingested = await api(env, `/api/internal/analysis-runs/${runId}/ingest`, {
      method: "POST",
      body: JSON.stringify({ ...ingestBody, analysis: aiAnalysis }),
    });
    expect(ingested.status).toBe(200);
    const result = await ingested.json() as { snapshotId: string; score: number };
    expect(result.snapshotId).toEqual(expect.any(String));
    expect(result.score).toBe(50);
    expect(runRow(sqlite, runId).status).toBe("completed");
    expect(productRow(sqlite, "prod-old").deferredWeek).toBe(1);
    const snapshot = sqlite.prepare(
      "SELECT ai_model AS aiModel FROM sentiment_snapshots WHERE id = ?",
    ).get(result.snapshotId) as { aiModel: string };
    expect(snapshot.aiModel).toBe("muse");
  });

  it("fails with INSUFFICIENT_EVIDENCE when supplied analysis classifies fewer than three items", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due" });
    const env = createEnv(db, async () => {
      throw new Error("env.AI.run must not be called when analysis is supplied");
    });

    const created = await api(env, "/api/internal/analysis-runs", { method: "POST", body: "{}" });
    const { runId } = await created.json() as { runId: string };

    const res = await api(env, `/api/internal/analysis-runs/${runId}/ingest`, {
      method: "POST",
      body: JSON.stringify({
        ...ingestBody,
        analysis: {
          ...aiAnalysis,
          classifications: [
            { id: "1", sentiment: "positive" },
            { id: "2", sentiment: "neutral" },
          ],
        },
      }),
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ errorCode: "INSUFFICIENT_EVIDENCE" });
    expect(runRow(sqlite, runId)).toMatchObject({
      status: "failed",
      errorCode: "INSUFFICIENT_EVIDENCE",
    });
    expect(productRow(sqlite, "prod-old").deferredDay).toBe(1);
  });

  it("stores empty movementDrivers on first reading and delta-aware drivers on subsequent readings", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due" });
    const prompts: string[] = [];
    let call = 0;
    const env = {
      DB: db,
      INGEST_TOKEN: TOKEN,
      AI_MODEL: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      ASSETS: {} as Fetcher,
      ANALYTICS: {} as Fetcher,
      AI: {
        run: async (_model: string, input: { messages: Array<{ content: string }> }) => {
          prompts.push(input.messages[0]?.content ?? "");
          call += 1;
          if (call === 1) {
            return {
              response: {
                ...aiAnalysis,
                movementDrivers: ["Should be ignored on first reading"],
              },
            };
          }
          return {
            response: {
              ...aiAnalysis,
              classifications: [
                { id: "1", sentiment: "negative" },
                { id: "2", sentiment: "negative" },
                { id: "3", sentiment: "negative" },
              ],
              summary: "Admins report rollout regressions.",
              movementDrivers: ["Shared mailbox regression after update"],
            },
          };
        },
      } as unknown as Env["AI"],
      PUBLIC_API_RATE_LIMITER: { limit: async () => ({ success: true }) },
    } as Env;

    const first = await api(env, "/api/internal/analysis-runs", {
      method: "POST",
      body: JSON.stringify({ productSlug: "oldest-due" }),
    });
    const firstRun = await first.json() as { runId: string };
    expect((await api(env, `/api/internal/analysis-runs/${firstRun.runId}/ingest`, {
      method: "POST",
      body: JSON.stringify(ingestBody),
    })).status).toBe(200);

    const firstDetail = await (await api(env, "/api/products/oldest-due")).json() as {
      product: { snapshot: { classifiedEvidenceCount: number; movementDrivers: string[] } };
    };
    expect(firstDetail.product.snapshot.classifiedEvidenceCount).toBe(3);
    expect(firstDetail.product.snapshot.movementDrivers).toEqual([]);
    expect(prompts[0]).toContain("first reading");

    // Ensure the second snapshot sorts strictly after the first in SQLite.
    sqlite.prepare("UPDATE sentiment_snapshots SET analyzed_at = '2026-09-01T00:00:00.000Z'").run();

    const second = await api(env, "/api/internal/analysis-runs", {
      method: "POST",
      body: JSON.stringify({ productSlug: "oldest-due" }),
    });
    const secondRun = await second.json() as { runId: string };
    expect((await api(env, `/api/internal/analysis-runs/${secondRun.runId}/ingest`, {
      method: "POST",
      body: JSON.stringify(ingestBody),
    })).status).toBe(200);

    expect(prompts[1]).toContain("Previous reading context (score 50/100):");
    expect(prompts[1]).toContain("Mixed recent discussion.");

    const secondDetail = await (await api(env, "/api/products/oldest-due")).json() as {
      product: { snapshot: { classifiedEvidenceCount: number; movementDrivers: string[]; momentum: number } };
    };
    expect(secondDetail.product.snapshot.classifiedEvidenceCount).toBe(3);
    expect(secondDetail.product.snapshot.momentum).toBe(-50);
    expect(secondDetail.product.snapshot.movementDrivers).toEqual(["Shared mailbox regression after update"]);
  });

  it("returns an AI scoring error and defers the product for one day", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due" });
    const env = createEnv(db, async () => {
      throw new Error("model overloaded");
    });

    const created = await api(env, "/api/internal/analysis-runs", { method: "POST", body: "{}" });
    const { runId } = await created.json() as { runId: string };
    const failed = await api(env, `/api/internal/analysis-runs/${runId}/ingest`, {
      method: "POST",
      body: JSON.stringify(ingestBody),
    });
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ errorCode: "AI_SCORING_FAILED", message: "model overloaded" });
    expect(runRow(sqlite, runId)).toMatchObject({
      status: "failed",
      errorCode: "AI_SCORING_FAILED",
      errorMessage: "model overloaded",
    });
    expect(productRow(sqlite, "prod-old").deferredDay).toBe(1);
    expect(await (await api(env, "/api/internal/analysis-runs/due")).json()).toEqual({ slugs: [] });
  });

  it("returns 400 on malformed or invalid ingest payloads and 404 on unknown runs", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due" });
    const env = createEnv(db, async () => ({ response: aiAnalysis }));

    const created = await api(env, "/api/internal/analysis-runs", { method: "POST", body: "{}" });
    const { runId } = await created.json() as { runId: string };

    const badJson = await api(env, `/api/internal/analysis-runs/${runId}/ingest`, {
      method: "POST",
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);
    expect(runRow(sqlite, runId).status).toBe("pending");

    const badSchema = await api(env, `/api/internal/analysis-runs/${runId}/ingest`, {
      method: "POST",
      body: JSON.stringify({ ...ingestBody, evidence: [] }),
    });
    expect(badSchema.status).toBe(400);
    expect(runRow(sqlite, runId).status).toBe("pending");

    const missingRun = await api(env, "/api/internal/analysis-runs/missing-run/ingest", {
      method: "POST",
      body: JSON.stringify(ingestBody),
    });
    expect(missingRun.status).toBe(404);
  });

  it("returns 422, marks the run failed, and defers one day when fewer than three items are classified", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due" });
    const env = createEnv(db, async () => ({
      response: {
        ...aiAnalysis,
        classifications: [
          { id: "1", sentiment: "positive" },
          { id: "2", sentiment: "neutral" },
        ],
      },
    }));

    const created = await api(env, "/api/internal/analysis-runs", { method: "POST", body: "{}" });
    const { runId } = await created.json() as { runId: string };
    const res = await api(env, `/api/internal/analysis-runs/${runId}/ingest`, {
      method: "POST",
      body: JSON.stringify(ingestBody),
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ errorCode: "INSUFFICIENT_EVIDENCE" });
    expect(runRow(sqlite, runId)).toMatchObject({
      status: "failed",
      errorCode: "INSUFFICIENT_EVIDENCE",
    });
    expect(productRow(sqlite, "prod-old").deferredDay).toBe(1);
    expect(await (await api(env, "/api/internal/analysis-runs/due")).json()).toEqual({ slugs: [] });
  });

  it("defers a product for one day when the bot reports failure", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due" });
    insertProduct(sqlite, { id: "prod-newer", slug: "newer-due", name: "Newer Due", nextAnalysisAt: "2020-06-01 00:00:00" });
    const env = createEnv(db);

    const created = await api(env, "/api/internal/analysis-runs", {
      method: "POST",
      body: JSON.stringify({ productSlug: "oldest-due" }),
    });
    const { runId } = await created.json() as { runId: string };
    const failed = await api(env, `/api/internal/analysis-runs/${runId}/fail`, {
      method: "POST",
      body: JSON.stringify({ errorCode: "COLLECTOR_FAILED", errorMessage: "no evidence" }),
    });
    expect(failed.status).toBe(200);
    expect(runRow(sqlite, runId)).toMatchObject({ status: "failed", errorCode: "COLLECTOR_FAILED", errorMessage: "no evidence" });
    expect(productRow(sqlite, "prod-old").deferredDay).toBe(1);
    expect(await (await api(env, "/api/internal/analysis-runs/due")).json()).toEqual({ slugs: ["newer-due"] });
  });

  it("times out stuck runs on the cron without dispatching GitHub", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due" });
    insertProduct(sqlite, { id: "prod-newer", slug: "newer-due", name: "Newer Due", nextAnalysisAt: "2999-01-01 00:00:00" });
    sqlite.prepare(`
      INSERT INTO analysis_runs (id, product_id, request_key, trigger_type, status, requested_at)
      VALUES ('run-old', 'prod-old', 'old-key', 'scheduled', 'collecting', '2020-01-01T00:00:00.000Z')
    `).run();
    // Seed requested_at in the production format (ISO text from
    // createAnalysisRun), not SQLite datetime() text: the two formats made
    // this test blind to the reconcileRuns comparison defect.
    sqlite.prepare(`
      INSERT INTO analysis_runs (id, product_id, request_key, trigger_type, status, requested_at)
      VALUES ('run-fresh', 'prod-newer', 'fresh-key', 'scheduled', 'pending', ?)
    `).run(new Date().toISOString());
    sqlite.prepare(`
      INSERT INTO analysis_runs (id, product_id, request_key, trigger_type, status, requested_at, completed_at)
      VALUES ('run-done', 'prod-newer', 'done-key', 'scheduled', 'completed', '2020-01-01T00:00:00.000Z', datetime('now'))
    `).run();

    const env = createEnv(db);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("cron must not dispatch GitHub");
    }) as typeof fetch;
    try {
      await runCron(env);
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(runRow(sqlite, "run-old")).toMatchObject({
      status: "failed",
      errorCode: "RUN_TIMEOUT",
      errorMessage: "Run exceeded the 30 minute timeout",
    });
    expect(productRow(sqlite, "prod-old").deferredDay).toBe(1);
    expect(runRow(sqlite, "run-fresh").status).toBe("pending");
    expect(runRow(sqlite, "run-done").status).toBe("completed");
    expect(productRow(sqlite, "prod-newer").nextAnalysisAt).toBe("2999-01-01 00:00:00");
  });

  it("times out a same-day ISO run and never shortens a newer completed run's schedule", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-stuck", slug: "stuck-today", name: "Stuck Today" });
    insertProduct(sqlite, { id: "prod-mixed", slug: "mixed-runs", name: "Mixed Runs", nextAnalysisAt: null });
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    // Stuck run requested in production ISO format earlier the same UTC day.
    sqlite.prepare(`
      INSERT INTO analysis_runs (id, product_id, request_key, trigger_type, status, requested_at)
      VALUES ('run-stuck', 'prod-stuck', 'stuck-key', 'scheduled', 'collecting', ?)
    `).run(minutesAgo(45));
    // A stale run plus a newer completed run for the same product; the
    // completion already set the product's schedule seven days out.
    sqlite.prepare(`
      INSERT INTO analysis_runs (id, product_id, request_key, trigger_type, status, requested_at)
      VALUES ('run-stale', 'prod-mixed', 'stale-key', 'scheduled', 'pending', ?)
    `).run(minutesAgo(50));
    sqlite.prepare(`
      INSERT INTO analysis_runs (id, product_id, request_key, trigger_type, status, requested_at, completed_at)
      VALUES ('run-newer', 'prod-mixed', 'newer-key', 'scheduled', 'completed', ?, ?)
    `).run(minutesAgo(40), minutesAgo(35));
    const sevenDaysOut = sqlite.prepare("SELECT datetime('now', '+7 days') AS value").get() as { value: string };
    sqlite.prepare("UPDATE products SET next_analysis_at = ? WHERE id = 'prod-mixed'").run(sevenDaysOut.value);

    const env = createEnv(db);
    await runCron(env);

    expect(runRow(sqlite, "run-stuck")).toMatchObject({ status: "failed", errorCode: "RUN_TIMEOUT" });
    expect(productRow(sqlite, "prod-stuck").deferredDay).toBe(1);
    // The stale run still times out, but the completed run's +7-day schedule stands.
    expect(runRow(sqlite, "run-stale")).toMatchObject({ status: "failed", errorCode: "RUN_TIMEOUT" });
    expect(productRow(sqlite, "prod-mixed").nextAnalysisAt).toBe(sevenDaysOut.value);
    expect(productRow(sqlite, "prod-mixed").deferredWeek).toBe(1);
  });

  it("does not resurrect a failed run on a late ingest", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due" });
    const env = createEnv(db, async () => ({ response: aiAnalysis }));

    const created = await api(env, "/api/internal/analysis-runs", {
      method: "POST",
      body: JSON.stringify({ productSlug: "oldest-due" }),
    });
    const { runId } = await created.json() as { runId: string };
    const failed = await api(env, `/api/internal/analysis-runs/${runId}/fail`, {
      method: "POST",
      body: JSON.stringify({ errorCode: "COLLECTOR_FAILED", errorMessage: "no evidence" }),
    });
    expect(failed.status).toBe(200);

    const late = await api(env, `/api/internal/analysis-runs/${runId}/ingest`, {
      method: "POST",
      body: JSON.stringify(ingestBody),
    });
    expect(late.status).toBe(409);
    expect(runRow(sqlite, runId)).toMatchObject({
      status: "failed",
      errorCode: "COLLECTOR_FAILED",
      errorMessage: "no evidence",
    });
    const snapshots = sqlite.prepare(
      "SELECT COUNT(*) AS count FROM sentiment_snapshots WHERE analysis_run_id = ?",
    ).get(runId) as { count: number };
    expect(snapshots.count).toBe(0);
    expect(productRow(sqlite, "prod-old").deferredDay).toBe(1);
    expect(productRow(sqlite, "prod-old").deferredWeek).toBe(0);
  });

  it("rejects late start and fail calls against a completed run", async () => {
    const { sqlite, db } = createDatabase();
    insertProduct(sqlite, { id: "prod-old", slug: "oldest-due", name: "Oldest Due" });
    const env = createEnv(db, async () => ({ response: aiAnalysis }));

    const created = await api(env, "/api/internal/analysis-runs", { method: "POST", body: "{}" });
    const { runId } = await created.json() as { runId: string };
    expect((await api(env, `/api/internal/analysis-runs/${runId}/start`, { method: "POST", body: "{}" })).status).toBe(200);
    const ingested = await api(env, `/api/internal/analysis-runs/${runId}/ingest`, {
      method: "POST",
      body: JSON.stringify(ingestBody),
    });
    expect(ingested.status).toBe(200);
    expect(runRow(sqlite, runId).status).toBe("completed");
    expect(productRow(sqlite, "prod-old").deferredWeek).toBe(1);

    const lateFail = await api(env, `/api/internal/analysis-runs/${runId}/fail`, {
      method: "POST",
      body: JSON.stringify({ errorCode: "COLLECTOR_FAILED", errorMessage: "late failure" }),
    });
    expect(lateFail.status).toBe(409);
    expect(runRow(sqlite, runId)).toMatchObject({ status: "completed", errorCode: null, errorMessage: null });
    expect(productRow(sqlite, "prod-old").deferredWeek).toBe(1);
    expect(productRow(sqlite, "prod-old").deferredDay).toBe(0);

    const lateStart = await api(env, `/api/internal/analysis-runs/${runId}/start`, { method: "POST", body: "{}" });
    expect(lateStart.status).toBe(409);
    expect(runRow(sqlite, runId).status).toBe("completed");

    expect((await api(env, "/api/internal/analysis-runs/missing-run/start", { method: "POST", body: "{}" })).status).toBe(404);
    expect((await api(env, "/api/internal/analysis-runs/missing-run/fail", {
      method: "POST",
      body: JSON.stringify({ errorCode: "X", errorMessage: "y" }),
    })).status).toBe(404);
  });

  it("attempts every cron step even when an early step fails", async () => {
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    const brokenDb = {
      prepare() {
        throw new Error("d1 unavailable");
      },
      async batch() {
        throw new Error("d1 unavailable");
      },
    } as unknown as D1Database;
    try {
      await runScheduledMonitoring({ DB: brokenDb } as Env);
    } finally {
      console.error = originalError;
    }
    const events = logged.map((line) => {
      try {
        return (JSON.parse(line) as { event?: string }).event;
      } catch {
        return undefined;
      }
    });
    expect(events).toContain("reconcile_failed");
    expect(events).toContain("retention_failed");
    expect(events).toContain("signal_collection_failed");
  });
});
