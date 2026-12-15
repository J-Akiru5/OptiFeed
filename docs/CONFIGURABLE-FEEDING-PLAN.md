# User-configurable precision feeding — SSOT / mission plan

**Mission:** M-CONFIG-FEEDING · **Issue:** [#1043](https://github.com/J-Akiru5/OptiFeed/issues/1043) · **Branch:** `feat/configurable-feeding` · **Worktree:** `.worktrees/configurable-feeding`

## Objective

Make validated user configuration determine feeding behavior: feed profiles and calibration, multiple schedules with unequal allocations, versioned device configuration and traceable feeding history. Keep the physical/electrical safety interlocks and existing production records.

## Decisions

| # | Decision | Reason |
| --- | --- | --- |
| D1 | `ScheduleCommand` stays the device command/sync audit log; new `FeedingSchedule` + `FeedingAllocation` models hold user intent. | Avoid rewriting a working synchronization path and preserve history. |
| D2 | `FeedProfile` + existing `CalibrationRun` (linked, immutable) provide per-feed calibration; latest `accepted = true` record is used unless a schedule pins a specific run. | Reuse the existing calibration model and keep recalibration history. |
| D3 | Additive migration and nullable `FeedEvent` links only (`feedProfileId`, `feedingScheduleId`, `calibrationRunId`, classification and execution metadata). | Existing rows remain valid; no backfill or data reset is required. |
| D4 | FCR includes production scheduled/manual/adjusted events and excludes `classification = "calibration"`. Existing rows retain current behavior. | Calibration is not feed given to fish. |
| D5 | A compiler creates a versioned `DeviceConfigVersion` payload and checksum. Invalid updates are rejected; the device keeps its last valid cached configuration. | No malformed update may silently replace a valid user configuration. |
| D6 | Legacy fields stay in the payload for the current firmware. Multi-schedule/unequal allocation uses a new `schema_version = 2` payload and firmware support. | Backward compatibility where possible, no silent fallback that changes the user's schedule. |
| D7 | Existing device caps (`dailyCapG`, max dose, hourly cap, relay runtime, minimum pulse) are explicit physical safety constraints, not hidden feeding policy. Values are rejected with a readable reason, never silently clamped. | Physical limits remain enforceable and visible to users. |
| D8 | No separate demo schema, no production promotion/migration, no flashing in this mission. | The change must be reviewable and deployable through `staging` only. |

## Audit of current constraints

- `ScheduleCommand` stores one `scheduleStart`/`scheduleEnd` and `feedsPerDay` per command; arbitrary schedules and unequal per-meal allocations are not modeled.
- `CalibrationRun` already stores duration, measured grams, before/after rates, acceptance and actor, but has no feed-profile relationship.
- `FeedEvent` stores `source` (`scheduled`/`dashboard`/`button`) and grams, but no feed profile, allocation, target runtime or calibration link.
- `DispenseGate` applies daily grams, hourly count, gap, dose and runtime constraints to every source. Those are retained as physical safety constraints.
- `createManualFeedRequest` applies the daily cap to manual dashboard requests; the same gate applies to physical button and dashboard feeds.
- FCR computes from real feed events and biomass, excluding `seed` and `synthetic`; calibration must be excluded explicitly once classification is linked.

## Task checklist (mirrors #1043)

- [x] T1 Audit hardcoded limits, schedule flow, calibration flow, FCR and ESP32 safety boundaries.
- [ ] T2 Add FeedProfile and feed-specific CalibrationRun linkage with immutable calibration history.
- [ ] T3 Add FeedingSchedule + FeedingAllocation with per-schedule feed profile, times, arbitrary allocations and enable/disable.
- [ ] T4 Add configuration version/payload/ack metadata and validated server compiler with backward-compatible defaults.
- [ ] T5 Add feed profile CRUD/archive, calibration create/approve, schedule CRUD/enable/disable actions and authorization.
- [ ] T6 Add unified configuration UI with current values, validation, sync state and i18n.
- [ ] T7 Feed classification + feed/profile/schedule linkage on FeedEvent; FCR excludes calibration events and preserves history.
- [ ] T8 ESP32 config schema v2: multiple schedules, unequal allocations, per-feed calibration, cached valid config, safe execution IDs, no silent defaults; keep safety interlocks.
- [ ] T9 Focused tests, full quality gate, bundle budget, migration safety review and PR to staging.
- [ ] T10 Documentation: SSOT plan, ADR, migration/deploy notes, known limits and follow-ups.

## Acceptance evidence required

- Additive migration applies cleanly to the verified development database.
- CRUD and archive preserve historical links; completed feeds are not recalculated.
- Equal and unequal allocations and more than two schedules are persisted and compiled.
- The firmware rejects malformed config and keeps its last valid cache; execution IDs prevent duplicate doses.
- FCR excludes calibration-only dispensing.
- `quality` and `bundle budget + latency` are green before merging to `staging`.

## Deployment notes

- Target: `staging` via PR only. No direct pushes to `develop`, `staging` or `main`.
- Apply migrations only to the verified development target. Production migration requires a separate owner decision.
- The new multi-schedule firmware schema must be flashed before devices can execute more than the legacy two-time schedule. No flash is performed by this mission.

## Open PR overlap

PR #1004 (`feat/safe-mode-supervised-override`) touches the hardware page, `app/api/feed-command`, ingest and firmware-config tests. This mission avoids those files where practical and keeps its changes in new modules plus additive schema fields.

## Status log

- 2026-12-15: Mission created, branch/worktree established, architecture and audit recorded, #1043 opened.

### T2/T5a backend slice — 2026-12-15

- Added owner/farm-scoped feed profile list/create/edit/archive actions, DTO loaders, validation and transactional `DeviceStateEvent` audit entries. Archive is idempotent and does not delete historical links.
- Added feed-specific calibration create/list/approve actions with measured-rate calculation, immutable approval history and deterministic latest-accepted selection. Missing or invalid accepted rates return explicit errors; no device/default rate is substituted.
- Added focused pure/action tests and feed-profile locale keys. Verified with 57 passing targeted/i18n tests, web typecheck and scoped Biome checks. Schedules, FCR, frontend and firmware are unchanged.
