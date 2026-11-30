-- Automatic cash cut could only be scheduled on the hour (23:00, 22:00…) —
-- lets it be scheduled at any minute too (e.g. 23:30).
ALTER TABLE cash_cut_settings
  ADD COLUMN minute TINYINT UNSIGNED NOT NULL DEFAULT 0 AFTER hour;
