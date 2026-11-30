import type { ProductSummary, SnapshotSummary } from "../shared/contracts";
import { microsoftInvestmentFromRow } from "../shared/investment";

type ProductRow = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  analysis_query: string;
  aliases_json: string;
  source_config_json: string;
  is_active: number;
  next_analysis_at: string | null;
  last_analyzed_at: string | null;
  lifecycle_status: "draft" | "ready" | "active" | "archived";
};

type SnapshotRow = {
  id: string;
  analyzed_at: string;
  barometer_score: number;
  temperature: SnapshotSummary["temperature"];
  momentum: number;
  confidence: SnapshotSummary["confidence"];
  discussion_volume: SnapshotSummary["discussionVolume"];
  summary: string;
  positive_signals_json: string;
  negative_signals_json: string;
  movement_drivers_json: string | null;
  classified_evidence_count: number;
  source_breakdown_json: string;
  source_status_json: string;
};

export type PreviousSnapshotContext = {
  barometerScore: number;
  summary: string;
  positiveSignals: string[];
  negativeSignals: string[];
};

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function mapSnapshot(row: SnapshotRow | null): SnapshotSummary | null {
  if (!row) return null;
  return {
    id: row.id,
    analyzedAt: row.analyzed_at,
    barometerScore: row.barometer_score,
    temperature: row.temperature,
    momentum: row.momentum,
    confidence: row.confidence,
    discussionVolume: row.discussion_volume,
    summary: row.summary,
    positiveSignals: parseJson(row.positive_signals_json, []),
    negativeSignals: parseJson(row.negative_signals_json, []),
    movementDrivers: parseJson(row.movement_drivers_json ?? "[]", []),
    classifiedEvidenceCount: row.classified_evidence_count,
    sourceBreakdown: parseJson(row.source_breakdown_json, {
      reddit: 0, x: 0, blogs: 0, forums: 0, youtube: 0, other: 0,
    }),
    sourceStatus: parseJson(row.source_status_json, {}),
  };
}

export async function getProducts(db: D1Database): Promise<ProductSummary[]> {
  const { results } = await db.prepare(`
    SELECT p.*,
      s.id AS snapshot_id, s.analyzed_at, s.barometer_score, s.temperature, s.momentum,
      s.confidence, s.discussion_volume, s.summary, s.positive_signals_json,
      s.negative_signals_json, s.movement_drivers_json, s.classified_evidence_count,
      s.source_breakdown_json, s.source_status_json,
      ann.window_start AS announcement_window_start,
      ann.window_end AS announcement_window_end,
      ann.as_of AS announcement_as_of,
      ann.message_center_count AS announcement_message_center_count,
      ann.roadmap_count AS announcement_roadmap_count,
      ann.roadmap_status_json AS announcement_roadmap_status_json
    FROM products p
    LEFT JOIN sentiment_snapshots s ON s.id = (
      SELECT id FROM sentiment_snapshots
      WHERE product_id = p.id ORDER BY analyzed_at DESC LIMIT 1
    )
    LEFT JOIN product_announcements ann ON ann.product_id = p.id
    WHERE p.is_active = 1 AND p.lifecycle_status = 'active'
    ORDER BY p.name
  `).all<ProductRow & SnapshotRow & {
    snapshot_id: string | null;
    announcement_window_start: string | null;
    announcement_window_end: string | null;
    announcement_as_of: string | null;
    announcement_message_center_count: number | null;
    announcement_roadmap_count: number | null;
    announcement_roadmap_status_json: string | null;
  }>();

  return results.map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    isActive: row.is_active === 1,
    nextAnalysisAt: row.next_analysis_at,
    lastAnalyzedAt: row.last_analyzed_at,
    snapshot: row.snapshot_id ? mapSnapshot({ ...row, id: row.snapshot_id }) : null,
    isStale: isStale(row.last_analyzed_at),
    microsoftInvestment: microsoftInvestmentFromRow(row),
  }));
}


export async function getProductBySlug(db: D1Database, slug: string): Promise<ProductSummary | null> {
  return (await getProducts(db)).find((product) => product.slug === slug) ?? null;
}

export type SitemapProduct = {
  slug: string;
  lastModified: string | null;
};

export async function listSitemapProducts(db: D1Database): Promise<SitemapProduct[]> {
  const { results } = await db.prepare(`
    SELECT slug, COALESCE(last_analyzed_at, updated_at) AS last_modified
    FROM products
    WHERE is_active = 1 AND lifecycle_status = 'active'
    ORDER BY slug
  `).all<{ slug: string; last_modified: string | null }>();
  return results.map((row) => ({ slug: row.slug, lastModified: row.last_modified }));
}

export async function getProductRow(db: D1Database, id: string): Promise<ProductRow | null> {
  return db.prepare("SELECT * FROM products WHERE id = ?").bind(id).first<ProductRow>();
}

const DUE_PRODUCTS_SQL = `
  SELECT * FROM products
  WHERE is_active = 1
    AND lifecycle_status = 'active'
    AND (next_analysis_at IS NULL OR next_analysis_at <= datetime('now'))
  ORDER BY COALESCE(next_analysis_at, '1970-01-01') ASC, slug ASC
`;

export async function getDueProducts(db: D1Database, limit: number): Promise<ProductRow[]> {
  const { results } = await db.prepare(`${DUE_PRODUCTS_SQL} LIMIT ?`).bind(limit).all<ProductRow>();
  return results;
}

export async function listDueProductSlugs(db: D1Database): Promise<string[]> {
  const { results } = await db.prepare(DUE_PRODUCTS_SQL).all<Pick<ProductRow, "slug">>();
  return results.map((product) => product.slug);
}

export async function getPreviousScore(db: D1Database, productId: string): Promise<number | null> {
  const row = await db.prepare(`
    SELECT barometer_score FROM sentiment_snapshots
    WHERE product_id = ? ORDER BY analyzed_at DESC LIMIT 1
  `).bind(productId).first<{ barometer_score: number }>();
  return row?.barometer_score ?? null;
}

export async function getPreviousSnapshotContext(
  db: D1Database,
  productId: string,
): Promise<PreviousSnapshotContext | null> {
  const row = await db.prepare(`
    SELECT barometer_score, summary, positive_signals_json, negative_signals_json
    FROM sentiment_snapshots
    WHERE product_id = ? ORDER BY analyzed_at DESC LIMIT 1
  `).bind(productId).first<{
    barometer_score: number;
    summary: string;
    positive_signals_json: string;
    negative_signals_json: string;
  }>();
  if (!row) return null;
  return {
    barometerScore: row.barometer_score,
    summary: row.summary,
    positiveSignals: parseJson(row.positive_signals_json, []),
    negativeSignals: parseJson(row.negative_signals_json, []),
  };
}

export async function getHistory(db: D1Database, productId: string, days: number) {
  const { results } = await db.prepare(`
    SELECT analyzed_at AS analyzedAt, barometer_score AS barometerScore,
      momentum, temperature, discussion_volume AS discussionVolume
    FROM sentiment_snapshots
    WHERE product_id = ? AND datetime(analyzed_at) >= datetime('now', ?)
    ORDER BY analyzed_at ASC
  `).bind(productId, `-${days} days`).all();
  return results;
}

export async function getMentions(db: D1Database, snapshotId: string) {
  const { results } = await db.prepare(`
    SELECT source_type AS sourceType, source_title AS sourceTitle, source_url AS sourceUrl,
      sentiment, excerpt, published_at AS publishedAt
    FROM source_mentions WHERE snapshot_id = ? ORDER BY source_rank
  `).bind(snapshotId).all();
  return results;
}

export function isStale(lastAnalyzedAt: string | null): boolean {
  if (!lastAnalyzedAt) return true;
  return Date.now() - new Date(lastAnalyzedAt).getTime() > 10 * 24 * 60 * 60 * 1000;
}
