-- Policy/safety split: the scheduled daily cap is a soft policy ceiling that a
-- human override may exceed; the firmware's compiled hard daily ceiling still
-- applies to every source. Additive only: existing devices keep the legacy
-- "manual also respects the soft cap" behaviour.
ALTER TABLE "EnergyDevice"
  ADD COLUMN "humanOverrideBypassesScheduledCap" BOOLEAN NOT NULL DEFAULT false;
