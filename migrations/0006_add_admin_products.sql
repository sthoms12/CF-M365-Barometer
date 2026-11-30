-- Admin four (2026-11-30, Steve's call): restore Intune and Entra, add
-- Copilot Studio and Purview.
--
-- Intune and Entra were archived by 0003_archive_non_m365_products.sql,
-- which documented the restore path: set is_active = 1 and
-- lifecycle_status = 'active'. Their rows, history, and signal profiles
-- (src/worker/signal-catalog.ts) were never removed.
--
-- All four products get next_analysis_at = now so their first analysis
-- runs are due on the next due check.

UPDATE products
SET is_active = 1,
    lifecycle_status = 'active',
    next_analysis_at = datetime('now'),
    updated_at = datetime('now')
WHERE slug IN ('microsoft-intune', 'microsoft-entra');

INSERT INTO products (
  id, slug, name, description, analysis_query, aliases_json, source_config_json,
  is_active, lifecycle_status, next_analysis_at, created_at, updated_at
) VALUES
('prod-copilot-studio', 'copilot-studio', 'Microsoft Copilot Studio', 'Microsoft Copilot Studio for building custom AI agents and copilots.', '"Copilot Studio" Microsoft', '["Microsoft Copilot Studio"]', '{"subreddits":["Microsoft365","PowerPlatform"]}', 1, 'active', datetime('now'), datetime('now'), datetime('now')),
('prod-purview', 'microsoft-purview', 'Microsoft Purview', 'Microsoft Purview data governance, risk, and compliance for Microsoft 365.', '"Microsoft Purview"', '["Purview"]', '{"subreddits":["Microsoft365","sysadmin"]}', 1, 'active', datetime('now'), datetime('now'), datetime('now'));
