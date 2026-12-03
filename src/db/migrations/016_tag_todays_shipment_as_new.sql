-- One-off: products uploaded today were created before the "Nuevo modelo"
-- auto-tag existed, so they never got is_new = 1. Backfills just that day's
-- batch instead of touching the whole catalog.
UPDATE products SET is_new = 1 WHERE DATE(created_at) = '2026-12-02';
