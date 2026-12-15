-- M-CONFIG-FEEDING / #1043: additive user-defined feeding configuration.
-- Safe for existing data: no drops, renames, data resets or required backfills.

BEGIN;

CREATE TABLE IF NOT EXISTS "FeedProfile" (
  "id" TEXT NOT NULL,
  "farmId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "classification" TEXT NOT NULL,
  "pelletSizeMm" DOUBLE PRECISION,
  "description" TEXT,
  "archivedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FeedProfile_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "FeedProfile_farmId_fkey" FOREIGN KEY ("farmId")
    REFERENCES "Farm"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "FeedProfile_farmId_name_key" ON "FeedProfile"("farmId", "name");
CREATE INDEX IF NOT EXISTS "FeedProfile_farmId_archivedAt_idx" ON "FeedProfile"("farmId", "archivedAt");

CREATE TABLE IF NOT EXISTS "FeedingSchedule" (
  "id" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "pondId" TEXT NOT NULL,
  "feedProfileId" TEXT NOT NULL,
  "calibrationRunId" TEXT,
  "farmId" TEXT,
  "name" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "allocationMode" TEXT NOT NULL DEFAULT 'equal',
  "feedingRatePct" DOUBLE PRECISION NOT NULL,
  "daysOfWeek" INTEGER NOT NULL DEFAULT 127,
  "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FeedingSchedule_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "FeedingSchedule_deviceId_fkey" FOREIGN KEY ("deviceId")
    REFERENCES "EnergyDevice"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "FeedingSchedule_pondId_fkey" FOREIGN KEY ("pondId")
    REFERENCES "Pond"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "FeedingSchedule_feedProfileId_fkey" FOREIGN KEY ("feedProfileId")
    REFERENCES "FeedProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "FeedingSchedule_calibrationRunId_fkey" FOREIGN KEY ("calibrationRunId")
    REFERENCES "CalibrationRun"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "FeedingSchedule_deviceId_enabled_idx" ON "FeedingSchedule"("deviceId", "enabled");
CREATE INDEX IF NOT EXISTS "FeedingSchedule_pondId_idx" ON "FeedingSchedule"("pondId");
CREATE INDEX IF NOT EXISTS "FeedingSchedule_farmId_idx" ON "FeedingSchedule"("farmId");

CREATE TABLE IF NOT EXISTS "FeedingAllocation" (
  "id" TEXT NOT NULL,
  "scheduleId" TEXT NOT NULL,
  "timeLocal" TEXT NOT NULL,
  "grams" DOUBLE PRECISION NOT NULL,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FeedingAllocation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "FeedingAllocation_scheduleId_fkey" FOREIGN KEY ("scheduleId")
    REFERENCES "FeedingSchedule"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "FeedingAllocation_scheduleId_timeLocal_sortOrder_key"
  ON "FeedingAllocation"("scheduleId", "timeLocal", "sortOrder");
CREATE INDEX IF NOT EXISTS "FeedingAllocation_scheduleId_sortOrder_idx"
  ON "FeedingAllocation"("scheduleId", "sortOrder");

CREATE TABLE IF NOT EXISTS "DeviceConfigVersion" (
  "id" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "payload" JSONB NOT NULL,
  "checksum" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "acknowledgedAt" TIMESTAMP(3),
  "deviceTime" TEXT,
  "error" TEXT,
  CONSTRAINT "DeviceConfigVersion_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DeviceConfigVersion_deviceId_fkey" FOREIGN KEY ("deviceId")
    REFERENCES "EnergyDevice"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "DeviceConfigVersion_deviceId_version_key"
  ON "DeviceConfigVersion"("deviceId", "version");
CREATE INDEX IF NOT EXISTS "DeviceConfigVersion_deviceId_status_createdAt_idx"
  ON "DeviceConfigVersion"("deviceId", "status", "createdAt");

ALTER TABLE "CalibrationRun" ADD COLUMN IF NOT EXISTS "feedProfileId" TEXT;
ALTER TABLE "CalibrationRun" ADD COLUMN IF NOT EXISTS "feedRequestId" TEXT;
ALTER TABLE "FeedRequest" ADD COLUMN IF NOT EXISTS "feedProfileId" TEXT;
ALTER TABLE "ScheduleCommand" ADD COLUMN IF NOT EXISTS "configVersionId" TEXT;

ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "feedProfileId" TEXT;
ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "feedingScheduleId" TEXT;
ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "calibrationRunId" TEXT;
ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "classification" TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "targetGrams" DOUBLE PRECISION;
ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "targetDurationMs" INTEGER;
ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "actualDurationMs" INTEGER;
ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "actualGrams" DOUBLE PRECISION;
ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "initiatedById" TEXT;
ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "executionKey" TEXT;
ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "deviceResponse" TEXT;
ALTER TABLE "FeedEvent" ADD COLUMN IF NOT EXISTS "feedProfileSnapshot" JSONB;

CREATE INDEX IF NOT EXISTS "CalibrationRun_feedProfileId_accepted_createdAt_idx"
  ON "CalibrationRun"("feedProfileId", "accepted", "createdAt");
CREATE UNIQUE INDEX IF NOT EXISTS "FeedEvent_deviceId_executionKey_key"
  ON "FeedEvent"("deviceId", "executionKey");
CREATE INDEX IF NOT EXISTS "FeedEvent_deviceId_classification_idx"
  ON "FeedEvent"("deviceId", "classification");
CREATE INDEX IF NOT EXISTS "FeedEvent_feedingScheduleId_receivedAt_idx"
  ON "FeedEvent"("feedingScheduleId", "receivedAt");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CalibrationRun_feedProfileId_fkey') THEN
    ALTER TABLE "CalibrationRun" ADD CONSTRAINT "CalibrationRun_feedProfileId_fkey"
      FOREIGN KEY ("feedProfileId") REFERENCES "FeedProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ScheduleCommand_configVersionId_fkey') THEN
    ALTER TABLE "ScheduleCommand" ADD CONSTRAINT "ScheduleCommand_configVersionId_fkey"
      FOREIGN KEY ("configVersionId") REFERENCES "DeviceConfigVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FeedEvent_feedProfileId_fkey') THEN
    ALTER TABLE "FeedEvent" ADD CONSTRAINT "FeedEvent_feedProfileId_fkey"
      FOREIGN KEY ("feedProfileId") REFERENCES "FeedProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FeedEvent_feedingScheduleId_fkey') THEN
    ALTER TABLE "FeedEvent" ADD CONSTRAINT "FeedEvent_feedingScheduleId_fkey"
      FOREIGN KEY ("feedingScheduleId") REFERENCES "FeedingSchedule"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FeedEvent_calibrationRunId_fkey') THEN
    ALTER TABLE "FeedEvent" ADD CONSTRAINT "FeedEvent_calibrationRunId_fkey"
      FOREIGN KEY ("calibrationRunId") REFERENCES "CalibrationRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'CalibrationRun_feedRequestId_fkey') THEN
    ALTER TABLE "CalibrationRun" ADD CONSTRAINT "CalibrationRun_feedRequestId_fkey"
      FOREIGN KEY ("feedRequestId") REFERENCES "FeedRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FeedRequest_feedProfileId_fkey') THEN
    ALTER TABLE "FeedRequest" ADD CONSTRAINT "FeedRequest_feedProfileId_fkey"
      FOREIGN KEY ("feedProfileId") REFERENCES "FeedProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "FeedProfile" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FeedingSchedule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FeedingAllocation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "DeviceConfigVersion" ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'FeedProfile' AND policyname = 'tenant_app_feed_profile'
  ) THEN
    CREATE POLICY tenant_app_feed_profile ON "FeedProfile"
      FOR ALL TO optifeed_app
      USING (
        EXISTS (
          SELECT 1 FROM "Farm" f
          WHERE f.id = "FeedProfile"."farmId"
            AND f."ownerId" = ANY (string_to_array(current_setting('app.farm_ids', true), ','))
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1 FROM "Farm" f
          WHERE f.id = "FeedProfile"."farmId"
            AND f."ownerId" = ANY (string_to_array(current_setting('app.farm_ids', true), ','))
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'FeedingSchedule' AND policyname = 'tenant_app_feeding_schedule'
  ) THEN
    CREATE POLICY tenant_app_feeding_schedule ON "FeedingSchedule"
      FOR ALL TO optifeed_app
      USING (
        EXISTS (
          SELECT 1
          FROM "EnergyDevice" d
          JOIN "Pond" p ON p.id = d."pondId"
          WHERE d.id = "FeedingSchedule"."deviceId"
            AND p."ownerId" = ANY (string_to_array(current_setting('app.farm_ids', true), ','))
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1
          FROM "EnergyDevice" d
          JOIN "Pond" p ON p.id = d."pondId"
          WHERE d.id = "FeedingSchedule"."deviceId"
            AND p."ownerId" = ANY (string_to_array(current_setting('app.farm_ids', true), ','))
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'FeedingAllocation' AND policyname = 'tenant_app_feeding_allocation'
  ) THEN
    CREATE POLICY tenant_app_feeding_allocation ON "FeedingAllocation"
      FOR ALL TO optifeed_app
      USING (
        EXISTS (
          SELECT 1
          FROM "FeedingSchedule" s
          JOIN "EnergyDevice" d ON d.id = s."deviceId"
          JOIN "Pond" p ON p.id = d."pondId"
          WHERE s.id = "FeedingAllocation"."scheduleId"
            AND p."ownerId" = ANY (string_to_array(current_setting('app.farm_ids', true), ','))
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1
          FROM "FeedingSchedule" s
          JOIN "EnergyDevice" d ON d.id = s."deviceId"
          JOIN "Pond" p ON p.id = d."pondId"
          WHERE s.id = "FeedingAllocation"."scheduleId"
            AND p."ownerId" = ANY (string_to_array(current_setting('app.farm_ids', true), ','))
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'DeviceConfigVersion' AND policyname = 'tenant_app_device_config_version'
  ) THEN
    CREATE POLICY tenant_app_device_config_version ON "DeviceConfigVersion"
      FOR ALL TO optifeed_app
      USING (
        EXISTS (
          SELECT 1
          FROM "EnergyDevice" d
          JOIN "Pond" p ON p.id = d."pondId"
          WHERE d.id = "DeviceConfigVersion"."deviceId"
            AND p."ownerId" = ANY (string_to_array(current_setting('app.farm_ids', true), ','))
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1
          FROM "EnergyDevice" d
          JOIN "Pond" p ON p.id = d."pondId"
          WHERE d.id = "DeviceConfigVersion"."deviceId"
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
      "FeedProfile", "FeedingSchedule", "FeedingAllocation", "DeviceConfigVersion"
      TO optifeed_app;
  END IF;
END $$;

COMMIT;
