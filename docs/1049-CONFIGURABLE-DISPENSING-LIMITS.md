# Configurable dispensing limits - #1049

**Issue:** [#1049](https://github.com/J-Akiru5/OptiFeed/issues/1049) (assigned to J-Akiru5)
**Branch:** `feat/1049-configurable-dispensing-limits` - **Base:** `origin/staging@3114cb3`
**Worktree:** `C:/Users/Lenovo/AppData/Local/Temp/opencode/optifeed-1049`

## Objective

Every pellet-dispensing limit that can refuse a dose is reachable from Settings and
validated server-side, while the electrical/mechanical safety interlocks remain
authoritative. No hidden hard cap (5000 g/day, 6/hour, 10 s gap, 300 s relay)
may silently block an operator configuration.

> **Reconciliation note (#1065):** the Hardware settings form was simplified
> for the faculty demo: range/default text and +/- steppers were removed and a
> blank field now saves `0` (unlimited/no minimum) for all four dispensing
> limits. The owner explicitly chose truly unlimited settings after the relay
> and pulse safety tradeoff was explained. Positive values remain bounded.
>
> **Reconciliation note (PR #1053):** the daily feed ceiling was removed from
> the app in #1053. The `dailyCapG` column and the **Daily grams** row are now
> unused; the remaining configurable limits (hourly dispenses with 0 =
> unlimited, minimum gap, maximum relay run, motor minimum pulse and the
> per-device override form) are retained as specified below.

## Scope boundary

Only #1049. OP2 owns #1046/#1047 and PRs #1050/#1051; #1052 belongs to Karl.
The paused `feat/feeding-cap-policy` branch is superseded for this scope and stays
parked/unmodified as a preserved reference.

## Configurable contract

| Setting | Storage | Domain | Default |
| --- | --- | --- | --- |
| Daily grams | `EnergyDevice.dailyCapG` (0 = unlimited) | 0 or 1-50,000 g/day | 2,000 g/day |
| Dispenses per hour | `EnergyDevice.maxDispensesPerHour` | 0 = unlimited or 1-60 | 6 |
| Minimum gap | `EnergyDevice.minDispenseGapS` | 0 = no minimum or 1-3,600 s | 10 s |
| Maximum relay run | `EnergyDevice.maxDispenseMs` | 0 = no cap or 5,000-3,600,000 ms | 300,000 ms |
| Motor minimum pulse | `EnergyDevice.motorMinPulseMs` | 0 = no floor or 50-2,000 ms | 250 ms |

Optional device columns use `NULL` to inherit the platform/firmware default.
The Hardware settings **Dispensing limits** form saves a blank field as `0`
(issue #1065), so blank means unlimited/no minimum for all four fields. Existing
`NULL` rows keep inheriting the default until saved from the form.

Platform `feeding.limits.maxDispenseMs` remains a superadmin ceiling for positive
device values (writable 5 s-1 h) and `dailyCapFactor` may only lower a finite
daily cap; a daily value of `0` is never turned back into a cap. An explicit
per-device `0` is unlimited and is not lowered by the platform relay ceiling.
The hourly ceiling is 60 rather than 3,600 because the firmware gate keeps a
bounded rolling start history (64 slots).

Zero is accepted as the unlimited/no-minimum sentinel on every per-device field
(daily grams, hourly dispenses, minimum gap, relay time and motor pulse).
Positive values must still be inside the safe finite envelopes: negative, NaN,
fractional and above-envelope values are rejected with readable validation;
positive values below a finite minimum (for example 4,999 ms relay or 49 ms
pulse) are rejected too.

## Safety invariants retained

- Safe mode, brownout hold, OTA lock/probation, hardware-variant mismatch, busy
  relay and relay-overrun trip.
- Daily/per-dose, hourly, minimum-gap and minimum-pulse refusals when configured
  with positive values; 0 disables the corresponding guard. Positive configured
  values remain bounded sanity envelopes, never unchecked. Relay overrun,
  safe-mode, brownout, OTA, variant and device-approval guards always apply.
- Firmware validates the whole `config` object; invalid values reject it and the
  last-good NVS copy stays in force.
- Fallow ponds, offline devices, device approval and duplicate-request guards.
- Calibration keeps its own 5,000 g / 600,000 ms envelope.

## Implementation slices

- **Server/domain:** additive `EnergyDevice` limit columns + migration; widened
  `lib/limits-core.ts` contract; per-device resolved limits; updated feed-now,
  schedule, calibration and config-compiler guards; firmware config overlay;
  settings actions with audit and permission checks; backup allow-list.
- **Firmware:** widened `config.h` envelopes and v2 schedule envelope, unlimited
  daily/hourly semantics in `DispenseGate`, relay-time dose derivation, native
  tests and ESP32 build.
- **Settings UI:** unlimited daily-cap option; optional per-device override form
  with units/help/validation; en/hil/tl strings; focused component tests.
- **Parent integration:** hardware-page wiring, i18n reconciliation, migration
  validation, full test/quality/bundle gates, PR to `staging`, issue evidence.

## Verification required

- Migration applies cleanly and idempotently to a disposable local PostgreSQL
  cluster; no production/shared database apply.
- Server typecheck/lint/targeted tests; firmware native tests/build.
- Full web coverage, API checks, deployment/migration/security checks and Next
  production build; bundle budget/latency.
- Every limit path honours the configured values; invalid values have readable
  validation; last-good firmware config survives bad payloads.
