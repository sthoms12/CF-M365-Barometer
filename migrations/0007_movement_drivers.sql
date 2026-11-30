-- Store concise delta-aware "why it moved" drivers on each snapshot.
-- Populated by comparing the current reading's evidence against the product's
-- previous snapshot without changing the deterministic 0-100 barometer score.
ALTER TABLE sentiment_snapshots
  ADD COLUMN movement_drivers_json TEXT NOT NULL DEFAULT '[]';
