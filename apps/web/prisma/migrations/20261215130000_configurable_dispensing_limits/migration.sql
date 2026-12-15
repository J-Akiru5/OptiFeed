-- Issue #1049: configurable pellet dispensing limits.
-- Additive only: four nullable per-device columns. NULL keeps the existing
-- platform/firmware defaults (6 dispenses/hour, 10 s gap, 300000 ms relay,
-- 250 ms motor floor), so no existing row is rewritten or backfilled.
--
-- Prefix ledger: the newest migration on origin/staging at the time of writing
-- is 20261215120000_configurable_feeding; 20261215130000 is not used by any
-- other branch or open PR.

BEGIN;

ALTER TABLE "EnergyDevice"
  ADD COLUMN IF NOT EXISTS "maxDispensesPerHour" INTEGER,
  ADD COLUMN IF NOT EXISTS "minDispenseGapS" INTEGER,
  ADD COLUMN IF NOT EXISTS "maxDispenseMs" INTEGER,
  ADD COLUMN IF NOT EXISTS "motorMinPulseMs" INTEGER;

COMMIT;
