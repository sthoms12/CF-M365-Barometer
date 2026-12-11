import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { app } from "./index";

const shell = readFileSync(new URL("../../index.html", import.meta.url), "utf8");

const copilot = {
  id: "prod-copilot",
  slug: "microsoft-365-copilot",
  name: "Microsoft 365 Copilot",
  description: "Copilot across Office apps.",
  analysis_query: "q",
  aliases_json: "[]",
  source_config_json: "{}",
  is_active: 1,
  next_analysis_at: null,
  last_analyzed_at: "2026-06-07 15:04:00",
  lifecycle_status: "active",
  snapshot_id: "snap-1",
  analyzed_at: "2026-06-07 15:04:00",
  barometer_score: 72,
  temperature: "Warming",
  momentum: 4,
  confidence: "Low",
  discussion_volume: "Low",
  summary: "Community sentiment is cautiously positive.",
  positive_signals_json: JSON.stringify(["Useful drafts"]),
  negative_signals_json: JSON.stringify([]),
  source_breakdown_json: JSON.stringify({ reddit: 4, x: 0, blogs: 0, forums: 0, youtube: 0, other: 0 }),
  source_status_json: "{}",
};

const pending = {
  ...copilot,
  id: "prod-teams",
  slug: "teams-phone",
  name: "Teams Phone",
  description: "Cloud calling.",
  last_analyzed_at: null,
  snapshot_id: null,
};

function env(
  assetsFetch?: (request: Request) => Promise<Response>,
  analyticsFetch?: (request: Request) => Promise<Response>,
) {
  const fetched: string[] = [];
  const analyticsFetched: Array<{ method: string; path: string; body: string }> = [];
  return {
    fetched,
    analyticsFetched,
    bindings: {
      DB: {
        prepare(sql: string) {
          const statement = {
            bind() {
              return statement;
            },
            async all() {
              if (sql.includes("source_mentions")) {
                return {
                  results: [{
                    sourceType: "reddit",
                    sourceTitle: "Copilot thread",
                    sourceUrl: "https://example.com/thread",
                    sentiment: "positive",
                    excerpt: "Helpful for drafts.",
                  }],
                };
              }
              if (sql.includes("COALESCE")) {
                return {
                  results: [
                    { slug: "microsoft-365-copilot", last_modified: "2026-06-07 15:04:00" },
                    { slug: "teams-phone", last_modified: "2026-05-01 00:00:00" },
                  ],
                };
              }
              return { results: [copilot, pending] };
            },
          };
          return statement;
        },
      },
      ASSETS: {
        fetch: async (request: Request) => {
          fetched.push(new URL(request.url).pathname);
          if (assetsFetch) return assetsFetch(request);
          if (new URL(request.url).pathname === "/index.html") {
            return new Response(shell, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
          }
          return new Response("missing", { status: 404 });
        },
      },
      ANALYTICS: {
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          const body = request.method === "POST" ? await request.text() : "";
          analyticsFetched.push({ method: request.method, path, body });
          if (analyticsFetch) return analyticsFetch(request);
          return new Response("console.log('ok');", {
            status: 200,
            headers: {
              "content-type": "text/javascript; charset=utf-8",
              "access-control-allow-origin": "*",
            },
          });
        },
      },
      PUBLIC_API_RATE_LIMITER: {
        limit: async () => ({ success: true }),
      },
      INGEST_TOKEN: "secret",
    },
  };
}

describe("public crawl routes", () => {
  it("serves robots.txt as plain text", async () => {
    const { bindings } = env();
    const response = await app.request("http://localhost/robots.txt", {}, bindings);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    const body = await response.text();
    expect(body).toContain("Sitemap: https://www.m365-barometer.com/sitemap.xml");
    expect(body).not.toContain("<html");
  });

  it("serves sitemap.xml from D1 slugs", async () => {
    const { bindings } = env();
    const response = await app.request("http://localhost/sitemap.xml", {}, bindings);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/xml");
    const body = await response.text();
    expect(body).toContain("https://www.m365-barometer.com/products/microsoft-365-copilot");
    expect(body).toContain("https://www.m365-barometer.com/products/teams-phone");
    expect(body).toContain("https://www.m365-barometer.com/methodology");
    expect(body).toContain("https://www.m365-barometer.com/about");
    expect(body).not.toContain("<html");
  });

  it("renders home HTML for a non-JS client and keeps the React entry", async () => {
    const { bindings, fetched } = env();
    const response = await app.request("http://localhost/", {}, bindings);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const body = await response.text();
    expect(body).toContain("Microsoft 365 sentiment, measured in public.");
    expect(body).toContain("Barometer score: 72/100");
    expect(body).toContain("No automated reading is stored for this product yet.");
    expect(body).toContain("Independent project, not affiliated with Microsoft.");
    expect(body).toContain('type="module"');
    expect(fetched).toEqual(["/index.html"]);
  });

  it("renders a product page from D1 and 404s unknown slugs", async () => {
    const { bindings } = env();
    const found = await app.request("http://localhost/products/microsoft-365-copilot", {}, bindings);
    expect(found.status).toBe(200);
    const html = await found.text();
    expect(html).toContain("Community sentiment is cautiously positive.");
    expect(html).toContain("Helpful for drafts.");
    expect(html).toContain('rel="canonical" href="https://www.m365-barometer.com/products/microsoft-365-copilot"');

    const missing = await app.request("http://localhost/products/not-a-product", {}, bindings);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("content-type")).toContain("text/html");
    expect(await missing.text()).toContain("Page not found");
  });

  it("returns a real 404 for unknown paths and does not serve the SPA shell", async () => {
    const { bindings, fetched } = env();
    const response = await app.request("http://localhost/not-a-page", {}, bindings);
    expect(response.status).toBe(404);
    const body = await response.text();
    expect(body).toContain("Page not found");
    expect(body).not.toContain('id="root"');
    expect(fetched).toEqual([]);
  });

  it("passes real files through to assets and redirects /index.html", async () => {
    const { bindings, fetched } = env();
    const icon = await app.request("http://localhost/favicon.ico", {}, bindings);
    expect(icon.status).toBe(404);
    expect(fetched).toEqual(["/favicon.ico"]);

    const index = await app.request("http://localhost/index.html", {}, bindings);
    expect(index.status).toBe(301);
    expect(index.headers.get("location")).toBe("/");
  });

  it("advertises the Markdown mirror on HTML responses", async () => {
    const { bindings } = env();
    const response = await app.request("http://localhost/", {}, bindings);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("link")).toBe('<https://www.m365-barometer.com/>; rel="alternate"; type="text/markdown"');
    expect(response.headers.get("vary")).toContain("Accept");
  });

  it("serves the home Markdown mirror on Accept: text/markdown and at /index.md", async () => {
    const { bindings, fetched } = env();
    const negotiated = await app.request("http://localhost/", { headers: { Accept: "text/markdown" } }, bindings);
    expect(negotiated.status).toBe(200);
    expect(negotiated.headers.get("content-type")).toContain("text/markdown");
    expect(negotiated.headers.get("vary")).toContain("Accept");
    expect(negotiated.headers.get("link")).toContain('rel="alternate"; type="text/markdown"');
    const body = await negotiated.text();
    expect(body).toContain("# Microsoft 365 sentiment, measured in public.");
    expect(body).toContain("Barometer score: 72/100");
    expect(body).not.toContain("<html");

    const direct = await app.request("http://localhost/index.md", {}, bindings);
    expect(direct.status).toBe(200);
    expect(direct.headers.get("content-type")).toContain("text/markdown");
    expect(await direct.text()).toBe(body);
    // Markdown is rendered from D1 data, never from the app shell asset.
    expect(fetched).toEqual([]);
  });

  it("serves product Markdown mirrors and 404s unknown .md slugs", async () => {
    const { bindings } = env();
    const negotiated = await app.request("http://localhost/products/microsoft-365-copilot", { headers: { Accept: "text/markdown" } }, bindings);
    expect(negotiated.status).toBe(200);
    expect(negotiated.headers.get("content-type")).toContain("text/markdown");
    const body = await negotiated.text();
    expect(body).toContain("# Microsoft 365 Copilot");
    expect(body).toContain("Community sentiment is cautiously positive.");
    expect(body).toContain("Helpful for drafts.");

    const direct = await app.request("http://localhost/products/microsoft-365-copilot.md", {}, bindings);
    expect(direct.status).toBe(200);
    expect(await direct.text()).toBe(body);

    const index = await app.request("http://localhost/products.md", {}, bindings);
    expect(index.status).toBe(200);
    expect(await index.text()).toContain("# Microsoft 365 Products");

    const missing = await app.request("http://localhost/products/not-a-product.md", {}, bindings);
    expect(missing.status).toBe(404);
  });

  it("does not rate limit bearer-protected internal routes", async () => {
    let calls = 0;
    const { bindings } = env();
    bindings.PUBLIC_API_RATE_LIMITER = {
      limit: async () => {
        calls += 1;
        return { success: false };
      },
    };
    const response = await app.request("http://localhost/api/internal/analysis-runs/1/context", {}, bindings);
    expect(calls).toBe(0);
    expect(response.status).toBe(401);
  });

  it("serves methodology and about with canonical metadata and the footer", async () => {
    const { bindings, fetched } = env();
    const methodology = await app.request("http://localhost/methodology", {}, bindings);
    expect(methodology.status).toBe(200);
    expect(methodology.headers.get("content-type")).toContain("text/html");
    expect(methodology.headers.get("link")).toContain('rel="alternate"; type="text/markdown"');
    const html = await methodology.text();
    expect(html).toContain("<title>Methodology | M365 Barometer</title>");
    expect(html).toContain('name="description" content="How M365 Barometer computes its 0-100 sentiment score, temperature, confidence, and supply and demand estimates."');
    expect(html).toContain('rel="canonical" href="https://www.m365-barometer.com/methodology"');
    expect(html).toContain("Supply and demand figures are estimates.");
    expect(html).toContain("MIN_SOURCE_WEEKS");
    expect(html).toContain("mc.merill.net");
    expect(html).toContain('href="https://creativecommons.org/licenses/by/4.0/"');
    expect(html).toContain("CC BY 4.0");
    expect(html).toContain('href="/about"');
    expect(html).toContain('href="/methodology"');
    expect(fetched).toEqual(["/index.html"]);

    const about = await app.request("http://localhost/about", {}, bindings);
    expect(about.status).toBe(200);
    const aboutHtml = await about.text();
    expect(aboutHtml).toContain("<title>About | M365 Barometer</title>");
    expect(aboutHtml).toContain('name="description" content="An independent community radar of which Microsoft 365 products are gaining or losing traction. Not affiliated with Microsoft."');
    expect(aboutHtml).toContain('rel="canonical" href="https://www.m365-barometer.com/about"');
    expect(aboutHtml).toContain("independent organization");
    expect(aboutHtml).toContain("not affiliated with Microsoft");

    const markdown = await app.request("http://localhost/methodology", { headers: { Accept: "text/markdown" } }, bindings);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("content-type")).toContain("text/markdown");
    const mirror = await markdown.text();
    expect(mirror).toContain("# Methodology");
    expect(mirror).toContain("Supply and demand figures are estimates.");
    expect(mirror).not.toContain("<html");

    const direct = await app.request("http://localhost/about.md", {}, bindings);
    expect(direct.status).toBe(200);
    expect(await direct.text()).toContain("# About");
  });

  it("rate limits public API routes", async () => {
    const { bindings } = env();
    bindings.PUBLIC_API_RATE_LIMITER = { limit: async () => ({ success: false }) };
    const response = await app.request("http://localhost/api/health", {
      headers: { "CF-Connecting-IP": "203.0.113.9" },
    }, bindings);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
  });

  it("attaches security headers to public HTML, API, and 404 responses", async () => {
    const { bindings } = env();
    for (const url of ["http://localhost/", "http://localhost/api/health", "http://localhost/does-not-exist"]) {
      const response = await app.request(url, {}, bindings);
      const csp = response.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'self'");
      expect(csp).not.toContain("glass-portfolio");
      expect(csp).not.toContain(".workers.dev");
      expect(response.headers.get("content-security-policy-report-only")).toBeNull();
      expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(response.headers.get("permissions-policy")).toBe("camera=(), microphone=(), geolocation=()");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    }
  });

  it("redirects public *.workers.dev requests to the canonical custom domain", async () => {
    const { bindings } = env();
    const response = await app.request("https://m365-barometer.example.workers.dev/products/microsoft-365-copilot/?tab=trend", {}, bindings);
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("https://www.m365-barometer.com/products/microsoft-365-copilot?tab=trend");
    expect(response.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");

    // API calls on workers.dev stay reachable (e.g. external ingestion bot).
    const apiResponse = await app.request("https://m365-barometer.example.workers.dev/api/health", {}, bindings);
    expect(apiResponse.status).toBe(200);
  });

  it("proxies allowed same-origin analytics paths and blocks other /_a/* paths", async () => {
    const { bindings, analyticsFetched } = env();

    const scriptRes = await app.request("http://localhost/_a/s.js", {}, bindings);
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get("content-type")).toContain("text/javascript");
    expect(scriptRes.headers.get("access-control-allow-origin")).toBeNull();
    expect(await scriptRes.text()).toBe("console.log('ok');");

    const eventRes = await app.request("http://localhost/_a/e", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ project: "m365barometer", events: [] }),
    }, bindings);
    expect(eventRes.status).toBe(200);

    const flagsRes = await app.request("http://localhost/_a/f", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ project: "m365barometer" }),
    }, bindings);
    expect(flagsRes.status).toBe(200);

    expect(analyticsFetched).toEqual([
      { method: "GET", path: "/s.js", body: "" },
      { method: "POST", path: "/e", body: JSON.stringify({ project: "m365barometer", events: [] }) },
      { method: "POST", path: "/f", body: JSON.stringify({ project: "m365barometer" }) },
    ]);

    for (const [method, url] of [
      ["GET", "http://localhost/_a/admin"],
      ["GET", "http://localhost/_a/e"],
      ["POST", "http://localhost/_a/s.js"],
    ] as const) {
      const blocked = await app.request(url, { method }, bindings);
      expect(blocked.status).toBe(404);
    }
    expect(analyticsFetched).toHaveLength(3);
  });
});
