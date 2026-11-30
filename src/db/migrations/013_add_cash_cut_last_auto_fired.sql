-- Tracks the last time the automatic scheduler actually fired, independent
-- of whether the cash_cuts row it created still exists — deleting a cut
-- (see cashCuts.controller.js's deleteCashCut) must not make the scheduler
-- think that slot was never handled and fire again a minute later.
ALTER TABLE cash_cut_settings
  ADD COLUMN last_auto_fired_at TIMESTAMP NULL AFTER weekday;
