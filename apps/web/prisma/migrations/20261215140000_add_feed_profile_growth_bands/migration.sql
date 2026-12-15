-- #1055: editable feed-type growth bands.
-- Additive only: existing feed profiles keep their data; known standard types
-- get their shipped band as a starting point and remain fully editable.
BEGIN;

ALTER TABLE "FeedProfile" ADD COLUMN IF NOT EXISTS "minAvgWeightG" DOUBLE PRECISION;
ALTER TABLE "FeedProfile" ADD COLUMN IF NOT EXISTS "maxAvgWeightG" DOUBLE PRECISION;

UPDATE "FeedProfile"
SET "minAvgWeightG" = 0,
    "maxAvgWeightG" = 10,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "minAvgWeightG" IS NULL
  AND (
    lower(trim("name")) LIKE 'smass%'
    OR lower(trim("classification")) LIKE 'smass%'
  );

UPDATE "FeedProfile"
SET "minAvgWeightG" = 10,
    "maxAvgWeightG" = 100,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "minAvgWeightG" IS NULL
  AND (
    lower(trim("name")) LIKE 'starter%'
    OR lower(trim("classification")) LIKE 'starter%'
  );

UPDATE "FeedProfile"
SET "minAvgWeightG" = 100,
    "maxAvgWeightG" = 500,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "minAvgWeightG" IS NULL
  AND (
    lower(trim("name")) LIKE 'grower%'
    OR lower(trim("classification")) LIKE 'grower%'
  );

UPDATE "FeedProfile"
SET "minAvgWeightG" = 500,
    "maxAvgWeightG" = NULL,
    "updatedAt" = CURRENT_TIMESTAMP
WHERE "minAvgWeightG" IS NULL
  AND (
    lower(trim("name")) LIKE 'finisher%'
    OR lower(trim("classification")) LIKE 'finisher%'
  );

COMMIT;
