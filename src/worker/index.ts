import { Hono } from "hono";
import { ingestPayloadSchema } from "../shared/contracts";
import { buildHomeSections } from "../shared/home";
import {
  AiScoringError,
  InsufficientEvidenceError,
  RunNotFoundError,
  RunStateConflictError,
  ingestAnalysis,
} from "./analysis";
import {
  getHistory,
  getMentions,
  getProductBySlug,
  getProducts,
  listDueProductSlugs,
  listSitemapProducts,
} from "./db";
import {
  createBotAnalysisRun,
  markRunFailed,
  runScheduledMonitoring,
  runnerContext,
} from "./automation";
import { rateLimitPublicApi } from "./rate-limit";
import { bearerAuth } from "./security";
import { backfillSignalHistory, ingestExternalSignals, readSupplyDemand } from "./signals";
import {
  CANONICAL_ORIGIN,
  applySeoToShell,
  buildAboutPage,
  buildPrivacyPage,
  buildTermsPage,
  buildHomePage,
  buildMethodologyPage,
  buildProductPage,
  buildProductsPage,
  canonicalUrl,
  isStaticAssetPath,
  renderNotFoundHtml,
  renderRobotsTxt,
  renderSitemap,
  sitemapEntries,
  type PublicMention,
  type PublicPage,
} from "./seo";

const app = new Hono<{ Bindings: Env }>();

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "public, max-age=300",
};

// Hash of the <noscript><style> rule in index.html so no 'unsafe-inline' is needed in style-src.
const NOSCRIPT_STYLE_HASH = "'sha256-tPLngu2SYtCi9m+3RsEaUlBzkEuM+m0L+qmkbtcJAYc='";

const TIGHTENED_CSP = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "script-src-attr 'none'",
  `style-src 'self' ${NOSCRIPT_STYLE_HASH}`,
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' https://cloudflareinsights.com",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "upgrade-insecure-requests",
].join("; ");

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' https://static.cloudflareinsights.com https://glass-portfolio.sthoms105.workers.dev",
    "script-src-attr 'none'",
    `style-src 'self' ${NOSCRIPT_STYLE_HASH}`,
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self' https://cloudflareinsights.com https://glass-portfolio.sthoms105.workers.dev",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "upgrade-insecure-requests",
  ].join("; "),
  "Content-Security-Policy-Report-Only": TIGHTENED_CSP,
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "X-Frame-Options": "DENY",
};

function applySecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

app.onError((error, context) => {
  console.error(JSON.stringify({ event: "request_error", message: error.message, path: context.req.path }));
  return applySecurityHeaders(context.json({ error: "Internal server error" }, 500));
});

app.use("*", async (context, next) => {
  const url = new URL(context.req.url);
  const path = context.req.path;
  const method = context.req.method;

  // Redirect public traffic hitting the default *.workers.dev hostname to the
  // canonical custom domain so search engines do not index a duplicate host.
  if (
    (method === "GET" || method === "HEAD") &&
    url.hostname.endsWith(".workers.dev") &&
    !isApiPath(path)
  ) {
    const targetPath = path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
    context.res = applySecurityHeaders(
      context.redirect(`${CANONICAL_ORIGIN}${targetPath}${url.search}`, 301),
    );
    return;
  }

  if ((method === "GET" || method === "HEAD") && path.length > 1 && path.endsWith("/") && !isApiPath(path)) {
    url.pathname = path.replace(/\/+$/, "") || "/";
    context.res = applySecurityHeaders(context.redirect(`${url.pathname}${url.search}`, 301));
    return;
  }

  await next();
  context.res = applySecurityHeaders(context.res);
});

app.use("/api/*", rateLimitPublicApi());

app.get("/api/health", (context) => context.json({ ok: true }));

app.get("/api/products", async (context) => context.json({ products: await getProducts(context.env.DB) }));

app.get("/api/home", async (context) => {
  return context.json({ sections: buildHomeSections(await getProducts(context.env.DB)) });
});

app.get("/api/products/:slug", async (context) => {
  const product = await getProductBySlug(context.env.DB, context.req.param("slug"));
  if (!product) return context.json({ error: "Product not found" }, 404);
  const mentions = product.snapshot ? await getMentions(context.env.DB, product.snapshot.id) : [];
  const supplyDemand = await readSupplyDemand(context.env.DB, product.id);
  const allProducts = await getProducts(context.env.DB);
  const relatedProducts = allProducts.filter((item) => item.slug !== product.slug).slice(0, 6);
  return context.json({ product: { ...product, supplyDemand }, mentions, relatedProducts });
});

app.get("/api/products/:slug/history", async (context) => {
  const product = await getProductBySlug(context.env.DB, context.req.param("slug"));
  if (!product) return context.json({ error: "Product not found" }, 404);
  const days = Math.min(3650, Math.max(30, Number(context.req.query("days") ?? 365)));
  return context.json({ history: await getHistory(context.env.DB, product.id, days) });
});

// Token-protected endpoints used by the external analysis bot.
app.use("/api/internal/*", bearerAuth("INGEST_TOKEN"));
app.get("/api/internal/analysis-runs/due", async (context) => {
  return context.json({ slugs: await listDueProductSlugs(context.env.DB) });
});
app.post("/api/internal/analysis-runs", async (context) => {
  let productSlug: string | undefined;
  const raw = await context.req.text();
  if (raw.trim()) {
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return context.json({ error: "Expected a JSON object" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return context.json({ error: "Expected a JSON object" }, 400);
    }
    const supplied = (body as { productSlug?: unknown }).productSlug;
    if (supplied != null) {
      if (typeof supplied !== "string") return context.json({ error: "productSlug must be a string" }, 400);
      productSlug = supplied.trim() || undefined;
    }
  }

  const result = await createBotAnalysisRun(context.env.DB, productSlug);
  if (result.status === "none_due") return new Response(null, { status: 204 });
  if (result.status === "not_found") return context.json({ error: "Product not found" }, 404);
  return context.json({ runId: result.runId, context: result.context });
});
app.get("/api/internal/analysis-runs/:id/context", async (context) => {
  const result = await runnerContext(context.env.DB, context.req.param("id"));
  return result ? context.json(result) : context.json({ error: "Run not found" }, 404);
});
app.post("/api/internal/analysis-runs/:id/start", async (context) => {
  const runId = context.req.param("id");
  const run = await context.env.DB.prepare(
    "SELECT status FROM analysis_runs WHERE id = ?",
  ).bind(runId).first<{ status: string }>();
  if (!run) return context.json({ error: "Run not found" }, 404);
  if (run.status !== "pending" && run.status !== "dispatched") {
    return context.json({ error: `Run cannot be started from status ${run.status}` }, 409);
  }
  await context.env.DB.prepare(`
    UPDATE analysis_runs SET status = 'collecting', started_at = ?
    WHERE id = ? AND status IN ('pending', 'dispatched')
  `).bind(new Date().toISOString(), runId).run();
  return context.json({ ok: true });
});
app.post("/api/internal/analysis-runs/:id/ingest", async (context) => {
  let rawBody: unknown;
  try {
    rawBody = await context.req.json();
  } catch {
    return context.json({ error: "Expected a JSON object" }, 400);
  }
  const parsed = ingestPayloadSchema.safeParse(rawBody);
  if (!parsed.success) {
    return context.json(
      { error: "Invalid ingest payload", issues: parsed.error.issues.map((issue) => issue.message) },
      400,
    );
  }
  const runId = context.req.param("id");
  try {
    return context.json(await ingestAnalysis(context.env, runId, parsed.data));
  } catch (error) {
    if (error instanceof RunNotFoundError) {
      return context.json({ error: error.message }, 404);
    }
    if (error instanceof RunStateConflictError) {
      return context.json({ error: error.message }, 409);
    }
    if (error instanceof InsufficientEvidenceError) {
      const message = error.message.slice(0, 1000);
      console.warn(JSON.stringify({ event: "insufficient_evidence", runId, message }));
      await markRunFailed(context.env.DB, runId, error.errorCode, message);
      return context.json({ errorCode: error.errorCode, message }, 422);
    }
    if (!(error instanceof AiScoringError)) throw error;
    const message = (error.message || "AI scoring failed").slice(0, 1000);
    console.error(JSON.stringify({ event: "ai_scoring_failed", runId, message }));
    await markRunFailed(context.env.DB, runId, error.errorCode, message);
    return context.json({ errorCode: error.errorCode, message }, 500);
  }
});
app.post("/api/internal/signals/backfill", async (context) => {
  const raw = await context.req.text();
  let body: { weeks?: unknown; productSlug?: unknown; sources?: unknown } = {};
  if (raw.trim()) {
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      return context.json({ error: "Expected a JSON object" }, 400);
    }
  }
  const weeks = body.weeks === undefined ? 26 : body.weeks;
  if (typeof weeks !== "number" || !Number.isInteger(weeks) || weeks < 1 || weeks > 26) {
    return context.json({ error: "weeks must be an integer from 1 to 26" }, 400);
  }
  const productSlug = body.productSlug === undefined ? undefined : body.productSlug;
  if (productSlug !== undefined && typeof productSlug !== "string") {
    return context.json({ error: "productSlug must be a string" }, 400);
  }
  const allowed = new Set(["wikipedia", "hacker_news"]);
  const sources = body.sources === undefined ? undefined : body.sources;
  if (sources !== undefined && (!Array.isArray(sources) || sources.some((source) => typeof source !== "string" || !allowed.has(source)))) {
    return context.json({ error: "sources must be wikipedia and hacker_news" }, 400);
  }
  const result = await backfillSignalHistory(context.env, {
    weeks,
    productSlug,
    sources: sources as Array<"wikipedia" | "hacker_news"> | undefined,
  });
  if (productSlug && result.errors.some((error) => error.message === "Product not found")) {
    return context.json({ error: "Product not found" }, 404);
  }
  return context.json(result);
});
app.post("/api/internal/signals", async (context) => {
  let body: unknown;
  try {
    body = await context.req.json();
  } catch {
    return context.json({ error: "Expected a JSON object" }, 400);
  }
  const result = await ingestExternalSignals(context.env.DB, body);
  if ("error" in result) {
    const status = result.error.startsWith("Product not found") ? 404 : 400;
    return context.json({ error: result.error }, status);
  }
  return context.json(result);
});
app.post("/api/internal/analysis-runs/:id/fail", async (context) => {
  const body = await context.req.json<{ errorCode?: string; errorMessage?: string }>();
  const result = await markRunFailed(
    context.env.DB,
    context.req.param("id"),
    body.errorCode ?? "COLLECTOR_FAILED",
    body.errorMessage ?? "Collector failed",
  );
  if (result === "not_found") return context.json({ error: "Run not found" }, 404);
  if (result === "terminal") return context.json({ error: "Run is already in a terminal state" }, 409);
  return context.json({ ok: true });
});

app.get("/robots.txt", (context) => new Response(renderRobotsTxt(), {
  status: 200,
  headers: {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "public, max-age=3600",
  },
}));

app.get("/sitemap.xml", async (context) => {
  const products = await listSitemapProducts(context.env.DB);
  return new Response(renderSitemap(sitemapEntries(products)), {
    status: 200,
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=300",
    },
  });
});

app.get("/index.html", (context) => context.redirect("/", 301));
app.get("/", (context) => renderHtmlPage(context, { kind: "home" }, wantsMarkdown(context)));
app.get("/index.md", (context) => renderHtmlPage(context, { kind: "home" }, true));
app.get("/products", (context) => renderHtmlPage(context, { kind: "products" }, wantsMarkdown(context)));
app.get("/products.md", (context) => renderHtmlPage(context, { kind: "products" }, true));
app.get("/products/:slug", (context) => {
  const slug = context.req.param("slug");
  // A ".md" suffix on a product URL is an explicit Markdown mirror request.
  if (slug.endsWith(".md")) {
    return renderHtmlPage(context, { kind: "product", slug: slug.slice(0, -".md".length) }, true);
  }
  return renderHtmlPage(context, { kind: "product", slug }, wantsMarkdown(context));
});
app.get("/methodology", (context) => renderPreparedPage(context, buildMethodologyPage(), wantsMarkdown(context)));
app.get("/methodology.md", (context) => renderPreparedPage(context, buildMethodologyPage(), true));
app.get("/about", (context) => renderPreparedPage(context, buildAboutPage(), wantsMarkdown(context)));
app.get("/about.md", (context) => renderPreparedPage(context, buildAboutPage(), true));
app.get("/privacy", (context) => renderPreparedPage(context, buildPrivacyPage(), wantsMarkdown(context)));
app.get("/privacy.md", (context) => renderPreparedPage(context, buildPrivacyPage(), true));
app.get("/terms", (context) => renderPreparedPage(context, buildTermsPage(), wantsMarkdown(context)));
app.get("/terms.md", (context) => renderPreparedPage(context, buildTermsPage(), true));

function wantsMarkdown(context: { req: { header: (name: string) => string | undefined } }): boolean {
  return (context.req.header("accept") ?? "").toLowerCase().includes("text/markdown");
}

const ANALYTICS_GET_PATHS = new Set(["/s.js", "/replay.js"]);
const ANALYTICS_POST_PATHS = new Set(["/e", "/f"]);

app.all("/_a/*", async (context) => {
  const upstreamPath = context.req.path.slice("/_a".length);
  const method = context.req.method;
  const allowed =
    ((method === "GET" || method === "HEAD") && ANALYTICS_GET_PATHS.has(upstreamPath)) ||
    (method === "POST" && ANALYTICS_POST_PATHS.has(upstreamPath));
  if (!allowed) return new Response("Not found", { status: 404 });
  if (!context.env.ANALYTICS) return new Response("Analytics proxy unavailable", { status: 503 });

  const incomingUrl = new URL(context.req.url);
  const upstreamUrl = new URL(`${upstreamPath}${incomingUrl.search}`, "https://analytics.internal");
  const upstreamResponse = await context.env.ANALYTICS.fetch(new Request(upstreamUrl, context.req.raw));
  const headers = new Headers(upstreamResponse.headers);
  headers.delete("access-control-allow-origin");
  headers.delete("set-cookie");
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers,
  });
});

app.notFound((context) => {
  if (isApiPath(context.req.path)) return context.json({ error: "Not found" }, 404);
  if (isStaticAssetPath(context.req.path)) return context.env.ASSETS.fetch(context.req.raw);
  return new Response(renderNotFoundHtml(), {
    status: 404,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
    },
  });
});

async function renderHtmlPage(
  context: { req: { url: string }; env: Env },
  target: { kind: "home" } | { kind: "products" } | { kind: "product"; slug: string },
  markdown = false,
): Promise<Response> {
  const products = await getProducts(context.env.DB);
  let page: PublicPage;
  if (target.kind === "home") page = buildHomePage(products);
  else if (target.kind === "products") page = buildProductsPage(products);
  else {
    const product = products.find((item) => item.slug === target.slug);
    if (!product) {
      return new Response(renderNotFoundHtml(), {
        status: 404,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-robots-tag": "noindex",
        },
      });
    }
    const mentions = product.snapshot
      ? asMentions(await getMentions(context.env.DB, product.snapshot.id))
      : [];
    const supplyDemand = await readSupplyDemand(context.env.DB, product.id);
    const history = (await getHistory(context.env.DB, product.id, 365)).map((row) => ({
      analyzedAt: String(row.analyzedAt ?? ""),
      barometerScore: Number(row.barometerScore ?? 0),
    }));
    const relatedProducts = products.filter((item) => item.slug !== product.slug).slice(0, 6);
    page = buildProductPage({ ...product, supplyDemand }, mentions, history, relatedProducts);
  }

  return renderPreparedPage(context, page, markdown);
}

async function renderPreparedPage(
  context: { req: { url: string }; env: Env },
  page: PublicPage,
  markdown: boolean,
): Promise<Response> {
  const canonical = canonicalUrl(page.canonicalPath);
  if (markdown) {
    return new Response(page.markdown, {
      status: 200,
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "cache-control": "public, max-age=300",
        vary: "Accept",
        link: `<${canonical}>; rel="canonical", <${canonical}>; rel="alternate"; type="text/markdown"`,
      },
    });
  }

  const shell = await context.env.ASSETS.fetch(new Request(new URL("/index.html", context.req.url)));
  if (!shell.ok) return new Response("App shell unavailable", { status: 502 });
  return new Response(applySeoToShell(await shell.text(), page), {
    status: 200,
    headers: {
      ...HTML_HEADERS,
      vary: "Accept",
      link: `<${canonical}>; rel="alternate"; type="text/markdown"`,
    },
  });
}

function asMentions(rows: readonly Record<string, unknown>[]): PublicMention[] {
  return rows.map((row) => ({
    sourceType: String(row.sourceType ?? ""),
    sourceTitle: String(row.sourceTitle ?? ""),
    sourceUrl: typeof row.sourceUrl === "string" ? row.sourceUrl : null,
    sentiment: String(row.sentiment ?? ""),
    excerpt: String(row.excerpt ?? ""),
  }));
}

function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

export { app };

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, context: ExecutionContext) {
    context.waitUntil(runScheduledMonitoring(env));
  },
} satisfies ExportedHandler<Env>;
