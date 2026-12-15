# ADR-0008: User-configurable feeding with versioned device configuration

- **Status:** Accepted
- **Date:** 2026-12-15
- **Deciders:** OptiFeed engineering (mission M-CONFIG-FEEDING, issue #1043)
- **Related:** [#1043](https://github.com/J-Akiru5/OptiFeed/issues/1043), [`docs/CONFIGURABLE-FEEDING-PLAN.md`](../CONFIGURABLE-FEEDING-PLAN.md), ADR-0001

## Context

Feeding behavior was a single equal-spaced window (`scheduleStart`/`scheduleEnd`,
`feedsPerDay`) compiled into `ScheduleCommand`. Operators could not model
different feeds with different measured dispensing rates, unequal meal sizes,
weekday restrictions, or more than one schedule per device. `FeedEvent` carried
grams and a trigger source but no link to the feed, schedule, calibration or
execution that produced it, and FCR had no explicit way to exclude
calibration-only dispensing.

Physical and electrical safety limits (`DispenseGate`, relay-time envelope,
daily/HOURLY caps, minimum pulse, gap, safe mode, brownout hold) must remain
authoritative and must never be bypassed by a user or server configuration.
Existing production history must remain valid without a reset or mandatory
backfill.

## Decision

1. **User intent** lives in additive tables: `FeedProfile`,
   `FeedingSchedule`, `FeedingAllocation`, and `DeviceConfigVersion`.
   `ScheduleCommand` remains the device command/sync audit record; it now links
   to the config version it delivered.
2. **Per-feed calibration** extends the existing `CalibrationRun` with
   `feedProfileId`/`feedRequestId`. Approval is explicit
   (`accepted = true`); the latest accepted run for a feed profile and device is
   used unless a schedule pins a specific approved run. A missing or invalid
   accepted rate is rejected, never replaced by a device/default rate.
3. **Additive provenance** on `FeedEvent`: nullable `feedProfileId`,
   `feedingScheduleId`, `calibrationRunId`, execution/target/actual metadata and
   `classification` defaulting to `legacy` for historical rows. New writes
   classify as `scheduled`, `manual`, or `calibration`. FCR excludes
   `classification = "calibration"` in all read paths; historical rows keep
   their prior behavior.
4. **Server compiler** (`apps/web/lib/feeding/config-compiler.ts`) validates
   every schedule and device envelope with a readable rejection reason and
   produces a checksummed `DeviceConfigVersion` payload. A single equal
   schedule compiles to the backward-compatible `version: 1` contract.
   Multiple enabled schedules, custom/unequal allocations, weekday
   restrictions, or a paused/all-disabled configuration use `schema_version: 2`.
   No value is silently clamped.
5. **Sync compatibility:** the device sync route keeps the legacy flat fields
   for v1. A v2 payload travels only through the additive
   `config`/`config_rev`/`config_checksum`/`requires_v2`/`schema_version`
   fields with `schedule_changed: false`, so old firmware never applies a
   partial schedule and keeps its last valid schedule.
6. **Firmware v2** (`firmware/firmware-main/schedule.h`, firmware `1.12.0`)
   validates the whole payload (schema version, revision, checksum shape,
   schedule/allocation limits, weekday mask, per-feed rate, durations), caches
   the last valid payload in NVS, and holds a safe paused state if its cache is
   corrupt instead of falling back to a legacy/default schedule. Every
   scheduled allocation still passes through the shared `DispenseGate` and
   relay safety checks. Deterministic execution keys
   (`device:schedule:YYYYMMDD:HH:mm`) and persisted day/fired masks prevent a
   duplicate dose across retries or reboots.
7. **UI:** the Schedule page includes a configurable feeding panel for feed
   profiles, per-feed calibration, multiple schedules/allocations/days, and
   configuration sync status. It uses all three locale catalogues.
8. **Migration and deployment:** migration
   `20261215120000_configurable_feeding` is additive and idempotent, with tenant
   RLS on the new tables. It is validated against a disposable local PostgreSQL
   cluster; it is not applied to the shared production database by this
   mission. Landing is by PR to `staging`.

## Consequences

### Positive

- Operators can define feed-specific calibrations, several schedules, unequal
  allocations and weekday restrictions from validated configuration.
- Device configuration changes are versioned, checksummed, acknowledged and
  auditable; malformed payloads cannot half-apply.
- Feeding history is traceable to the feed profile, calibration and schedule
  execution, while existing rows remain valid.
- FCR no longer counts calibration dispensing as production feed.

### Negative / accepted costs

- Devices need firmware `1.12.0` or newer to execute v2 configurations
  (multiple schedules, unequal allocations, weekday restrictions). Older
  firmware keeps its last valid schedule and does not ack v2 until updated.
- The firmware keeps bounded fixed-size schedule structures (8 schedules, 24
  allocations per schedule, 48 total per day) and rejects configurations above
  them with a readable error; these are explicit device limits.
- Duplicate feeding times across enabled schedules are rejected because one
  relay cannot execute two due allocations simultaneously.
- A paused v1 configuration relies on updated firmware to acknowledge and
  enforce it; older firmware keeps its previous schedule until updated.

### Follow-ups

- Flash fleet devices with firmware `1.12.0` before promoting operators to
  multi-schedule/unequal configurations (owner decision; no flashing in this
  mission). Older firmware keeps its last valid schedule and cannot pause or
  accept v2 until updated.
- Existing dashboard/growth/calendar consumers still read the legacy `Pond`
  schedule summary fields for v2 configs; a canonical schedule resolver should
  replace that projection in follow-up work (the configurable panel and device
  execution use the versioned schedule data).
- The firmware validates the config revision and checksum shape and rejects
  inconsistent gram/duration pairs; the SHA-256 checksum remains a server-side
  revision/audit identifier because JSONB canonicalises key order. A canonical
  content hash shared by server and device can be added later if required.
- The NVS cached JSON uses the NVS string bound (~3.9 KB); oversized payloads
  are negatively acknowledged and keep the last valid cache. A binary/compact
  persistent format is a possible follow-up for maximum-size fleets.
- Production migration and `main` promotion remain separate owner decisions
  after the PR passes `quality` and `bundle budget + latency`.

## Links

- Implementation: `apps/web/prisma/schema.prisma`,
  `apps/web/prisma/migrations/20261215120000_configurable_feeding/migration.sql`,
  `apps/web/lib/feeding/config-compiler.ts`,
  `apps/web/lib/actions/feed-profiles.ts`,
  `apps/web/lib/actions/feeding-schedules.ts`,
  `apps/web/app/api/schedule-sync/route.ts`,
  `apps/web/app/api/ingest/route.ts`,
  `apps/web/components/feeding/configurable-feeding-panel.tsx`,
  `firmware/firmware-main/schedule.h`, `firmware/firmware-main/firmware-main.ino`
- Procedure / source of the decision: issue #1043 and
  `docs/CONFIGURABLE-FEEDING-PLAN.md`
- Related documents: `firmware/README.md`, `docs/deployment-workflow.md`
