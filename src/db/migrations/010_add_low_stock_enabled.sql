-- On/off switch for "bajo stock" badges/filters/notifications, separate
-- from the threshold itself — "agotado" (stock = 0) stays always-on
-- regardless. Defaults to on, preserving today's behavior.
ALTER TABLE app_settings
  ADD COLUMN low_stock_enabled TINYINT(1) NOT NULL DEFAULT 1 AFTER low_stock_threshold;
