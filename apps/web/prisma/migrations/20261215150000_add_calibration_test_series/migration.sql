-- Feed-test calibration recording and statistics: persist a multi-sample timed
-- test series next to its CalibrationRun so deviation, plus/minus error and the
-- summary statistics can be displayed and audited.
--
-- Additive and idempotent only: two new tables linked to CalibrationRun. No
-- existing row or column is modified, and a legacy single-sample run simply has
-- no CalibrationTestSeries row.
--
-- Prefix ledger: the newest migration on origin/staging at the time of writing
-- is 20261215140000_add_feed_profile_growth_bands; 20261215150000 is not used by
-- any other branch or open PR.

BEGIN;

CREATE TABLE IF NOT EXISTS "CalibrationTestSeries" (
  "id" TEXT NOT NULL,
  "calibrationRunId" TEXT NOT NULL,
  "sampleCount" INTEGER NOT NULL,
  "meanGrams" DOUBLE PRECISION NOT NULL,
  "medianGrams" DOUBLE PRECISION NOT NULL,
  "minGrams" DOUBLE PRECISION NOT NULL,
  "maxGrams" DOUBLE PRECISION NOT NULL,
  "rangeGrams" DOUBLE PRECISION NOT NULL,
  "sampleStdDevGrams" DOUBLE PRECISION,
  "meanRateGPerSecond" DOUBLE PRECISION NOT NULL,
  "medianRateGPerSecond" DOUBLE PRECISION NOT NULL,
  "minRateGPerSecond" DOUBLE PRECISION NOT NULL,
  "maxRateGPerSecond" DOUBLE PRECISION NOT NULL,
  "sampleStdDevRateGPerSecond" DOUBLE PRECISION,
  "plusMinusGrams" DOUBLE PRECISION,
  "plusMinusRateGPerSecond" DOUBLE PRECISION,
  "plusMinusPctOfMean" DOUBLE PRECISION,
  "recommendedRateGPerSecond" DOUBLE PRECISION NOT NULL,
  "selectedRateGPerSecond" DOUBLE PRECISION NOT NULL,
  "rateStrategy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CalibrationTestSeries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CalibrationTestSeries_calibrationRunId_key"
  ON "CalibrationTestSeries"("calibrationRunId");
CREATE INDEX IF NOT EXISTS "CalibrationTestSeries_createdAt_idx"
  ON "CalibrationTestSeries"("createdAt");

CREATE TABLE IF NOT EXISTS "CalibrationSample" (
  "id" TEXT NOT NULL,
  "seriesId" TEXT NOT NULL,
  "sampleIndex" INTEGER NOT NULL,
  "measuredGrams" DOUBLE PRECISION NOT NULL,
  "rateGPerSecond" DOUBLE PRECISION NOT NULL,
  "deviationGrams" DOUBLE PRECISION NOT NULL,
  "deviationRateGPerSecond" DOUBLE PRECISION NOT NULL,
  CONSTRAINT "CalibrationSample_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CalibrationSample_seriesId_sampleIndex_key"
  ON "CalibrationSample"("seriesId", "sampleIndex");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CalibrationTestSeries_calibrationRunId_fkey'
  ) THEN
    ALTER TABLE "CalibrationTestSeries" ADD CONSTRAINT "CalibrationTestSeries_calibrationRunId_fkey"
      FOREIGN KEY ("calibrationRunId") REFERENCES "CalibrationRun"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CalibrationSample_seriesId_fkey'
  ) THEN
    ALTER TABLE "CalibrationSample" ADD CONSTRAINT "CalibrationSample_seriesId_fkey"
      FOREIGN KEY ("seriesId") REFERENCES "CalibrationTestSeries"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "CalibrationTestSeries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CalibrationSample" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'CalibrationTestSeries'
      AND policyname = 'tenant_app_calibration_series'
  ) THEN
    CREATE POLICY tenant_app_calibration_series ON "CalibrationTestSeries"
      FOR ALL TO optifeed_app
      USING (
        EXISTS (
          SELECT 1
          FROM "CalibrationRun" cr
          JOIN "EnergyDevice" d ON d.id = cr."deviceId"
          JOIN "Pond" p ON p.id = d."pondId"
          WHERE cr.id = "CalibrationTestSeries"."calibrationRunId"
            AND p."ownerId" = ANY (string_to_array(current_setting('app.farm_ids', true), ','))
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1
          FROM "CalibrationRun" cr
          JOIN "EnergyDevice" d ON d.id = cr."deviceId"
          JOIN "Pond" p ON p.id = d."pondId"
          WHERE cr.id = "CalibrationTestSeries"."calibrationRunId"
            AND p."ownerId" = ANY (string_to_array(current_setting('app.farm_ids', true), ','))
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'CalibrationSample'
      AND policyname = 'tenant_app_calibration_sample'
  ) THEN
    CREATE POLICY tenant_app_calibration_sample ON "CalibrationSample"
      FOR ALL TO optifeed_app
      USING (
        EXISTS (
          SELECT 1
          FROM "CalibrationTestSeries" s
          JOIN "CalibrationRun" cr ON cr.id = s."calibrationRunId"
          JOIN "EnergyDevice" d ON d.id = cr."deviceId"
          JOIN "Pond" p ON p.id = d."pondId"
          WHERE s.id = "CalibrationSample"."seriesId"
            AND p."ownerId" = ANY (string_to_array(current_setting('app.farm_ids', true), ','))
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1
          FROM "CalibrationTestSeries" s
          JOIN "CalibrationRun" cr ON cr.id = s."calibrationRunId"
          JOIN "EnergyDevice" d ON d.id = cr."deviceId"
          JOIN "Pond" p ON p.id = d."pondId"
          WHERE s.id = "CalibrationSample"."seriesId"
            AND p."ownerId" = ANY (string_to_array(current_setting('app.farm_ids', true), ','))
        )
      );
  END IF;
END $$;

-- Explicit runtime-role grants for parity with the newer migrations. The role
-- is created by the tenant-role phase-1 migration; guard for fresh tooling
-- databases that only replay this migration in isolation.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'optifeed_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      "CalibrationTestSeries", "CalibrationSample"
      TO optifeed_app;
  END IF;
END $$;

COMMIT;
