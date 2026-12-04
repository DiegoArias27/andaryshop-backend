ALTER TABLE orders
  ADD COLUMN guest_name VARCHAR(190) NULL;

ALTER TABLE app_settings
  ADD COLUMN out_of_stock_enabled TINYINT(1) NOT NULL DEFAULT 1;

-- Directly addresses today's complaint: notifications for "agotado" were
-- burying the more actionable order ones for a shop that often sells down
-- to zero stock on single-unit pieces. Off from here on; re-enable from
-- Configuración if ever wanted back.
UPDATE app_settings SET out_of_stock_enabled = 0 WHERE id = 1;
