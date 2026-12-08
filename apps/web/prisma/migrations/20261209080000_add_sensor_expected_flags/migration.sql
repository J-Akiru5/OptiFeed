-- Expected-sensor policy: a missing DS18B20 water-temperature probe or HC-SR04
-- hopper sensor is a FAULT unless the dashboard marks it as intentionally
-- unplugged.
--
-- ADDITIVE ONLY. Both columns are NOT NULL with a DEFAULT true, so every
-- existing device keeps today's behaviour (missing sensor = fault) and no row
-- is rewritten or backfilled.
--
-- Prefix ledger: the newest applied prefix on origin/develop at the time of
-- writing is 20261107044500 (restore_error_event); 20261209080000 is not used
-- by any other branch or open PR.

ALTER TABLE "EnergyDevice"
  ADD COLUMN "waterTempExpected" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "hopperExpected" BOOLEAN NOT NULL DEFAULT true;
