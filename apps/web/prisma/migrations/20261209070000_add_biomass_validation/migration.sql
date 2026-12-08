-- Additive: staff validation stamp for biomass samples (Objective 3).
-- The feeder dose recalculates from the most recent *validated* sample, so a
-- sample the staff did not confirm can stay as history without moving the
-- device. Both columns are nullable: existing rows are simply unvalidated.
ALTER TABLE "BiomassLog" ADD COLUMN "validatedAt" TIMESTAMP(3);
ALTER TABLE "BiomassLog" ADD COLUMN "validatedBy" TEXT;
