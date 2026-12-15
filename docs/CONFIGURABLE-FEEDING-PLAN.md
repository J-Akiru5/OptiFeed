# User-configurable precision feeding — SSOT / mission plan

**Mission:** M-CONFIG-FEEDING · **Issue:** [#1043](https://github.com/J-Akiru5/OptiFeed/issues/1043) · **Branch:** `feat/configurable-feeding` · **ADR:** [`0008`](adr/0008-configurable-feeding.md)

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
- [x] T2 Add FeedProfile and feed-specific CalibrationRun linkage with immutable calibration history.
- [x] T3 Add FeedingSchedule + FeedingAllocation with per-schedule feed profile, times, arbitrary allocations and enable/disable.
- [x] T4 Add configuration version/payload/ack metadata and validated server compiler with backward-compatible defaults.
- [x] T5 Add feed profile CRUD/archive, calibration create/approve, schedule CRUD/enable/disable actions and authorization.
- [x] T6 Add unified configuration UI with current values, validation, sync state and i18n.
- [x] T7 Feed classification + feed/profile/schedule linkage on FeedEvent; FCR excludes calibration events and preserves history.
- [x] T8 ESP32 config schema v2: multiple schedules, unequal allocations, per-feed calibration, cached valid config, safe execution IDs, no silent defaults; keep safety interlocks.
- [ ] T9 Focused tests, full quality gate, bundle budget, migration safety review and PR to staging.
- [x] T10 Documentation: SSOT plan, ADR, migration/deploy notes, known limits and follow-ups.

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

### T3–T8 implementation slice — 2026-12-15

- Schema/migration `20261215120000_configurable_feeding`: additive `FeedProfile`, `FeedingSchedule`, `FeedingAllocation`, `DeviceConfigVersion`, nullable `CalibrationRun`/`FeedRequest`/`ScheduleCommand` links, `FeedEvent` provenance columns with `classification` default `legacy`, indexes, FKs and tenant RLS. Backup allow-list updated; `ScheduleCommand.configVersionId` and `FeedingAllocation` tenant scope covered.
- Compiler (`lib/feeding/config-compiler.ts`): validates schedule/allocation/rate/day/time inputs (including runtime-safe shapes and 24-allocation limit), rejects duplicate times across enabled schedules and doses below the configured minimum pulse or rounding to zero, enforces explicit device envelope (0.5–50 g/s, 5000 g/day, 300 s relay, 8 schedules, 24 allocations/schedule, 48/day), compiles v1 only when one equal schedule exactly matches legacy even spacing and the device scalar rate/dose, and v2 for multi/custom/weekday/paused or any mismatch; per-feed rate and compiled durations are included in the compact payload.
- Schedule actions (`lib/actions/feeding-schedules.ts`): create/update/toggle/delete with feed-profile/calibration ownership checks, transactional rollback on compile failure, supersession of old pending commands, versioned device payloads, audit events and schedule page revalidation. Paused all-disabled config compiles with no legacy window.
- Sync/ingest: `schedule-sync` serves v1 as flat legacy fields (no `config` object), v2 through additive `config`/`config_rev`/`config_checksum`/`requires_v2`/`schema_version` with `schedule_changed: false`; paused v1 sends `paused: true` with empty window. `ingest` accepts calibration-sourced dispenses, stores provenance/classification metadata, validates v2 acks (schema/rev/checksum), marks rejected configs/commands failed, and skips legacy Pond projection for v2/paused configs.
- FCR filters exclude `classification = "calibration"` in all three read paths while preserving legacy/production rows.
- Firmware: new pure `firmware/firmware-main/schedule.h` validates v2 payloads all-or-nothing, bounds schedules/allocations/days/rates/durations/daily grams, caches last-valid payload in NVS (`sch_v2`/rev/checksum), holds paused on corrupt cache, persists farm-day execution mask and deterministic execution keys, executes v2 via the shared `DispenseGate` with per-feed rate/duration, emits feed provenance fields, and sends accepted/negative acks. Firmware version bumped to `1.12.0`; native tests added (84 total passing); ESP32 `esp32dev-gpio25` build succeeded (RAM 18.9%, Flash 57.4%).
- UI: new `components/feeding/configurable-feeding-panel.tsx` on the Schedule page for feed profiles, calibration create/approve, schedule create/edit/toggle/delete, equal/custom allocations, weekday masks and configuration sync state. Legacy simple editor and legacy schedule/pond commands are blocked once configurable schedules exist. All strings added to `en`/`hil`/`tl` with Tagalog draft queue entries.
- Review fixes: firmware rejects gram/duration mismatch; provenance links are device/farm scoped; v1 only for legacy-identical spacing/dose/rate; paused compiles v2; v2 ACK requires schema/rev/checksum and terminal ACKs are ignored; calibration fallback is feeder-scoped; read actions require `view_dashboard`; `FeedProfile` tenant backup predicate corrected; restore-check updated; migration grants added; NVS persistence errors return a negative ACK; OTA guard handles cross-midnight weekday masks.
- Local migration validation: disposable PostgreSQL 17 cluster at `127.0.0.1:55432` (Supabase role/storage stubs), all 75 migrations applied through Prisma `migrate deploy`, `20261215120000_configurable_feeding` marked finished and re-run idempotently; tables, columns, FKs and four RLS policies verified. Shared staging/production Supabase was not touched.

### Verification status

- Focused Vitest suites (compiler, feed profiles, schedule actions, feed-event metadata, configurable UI, schedule-sync, ingest, FCR, backup allow-list, i18n parity, dashboard i18n) pass.
- `pnpm --dir apps/web typecheck` passes; `pnpm lint` passes (warnings only); `pnpm api:check`, `pnpm deploy:check`, migration ledger and security overrides pass.
- Full `pnpm --dir apps/web test:coverage`: 542 test files / 6,320 tests passed, coverage thresholds met.
- Firmware native tests 84/84 pass; ESP32 reference build succeeds (RAM 18.9%, Flash 57.4%).
- Next production build succeeds; latency baseline passes (3/3 gated endpoints).
- Bundle budget was refreshed explicitly for the new configurable-feeding client panel: `/[locale]/(dashboard)/dashboard/schedule/page` measured 1084.4 kB (previous baseline 1040.2 / budget 1061.1), budget updated to 1106.1 kB (2% tolerance); shared 433.6/441.3 kB. Justification is recorded in the staging PR; no other route budgets changed.
