# Water-temperature backfill

The water-temperature chart reads `WaterTempLog`. The DS18B20 probe is not
always online, so some active days have no temperature rows even though the
feeder reported hopper level and dispenses. The chart then looks broken next to
the feed and hopper charts.

`apps/web/scripts/backfill-water-temp.ts` reconstructs only the missing
buckets. It is deliberately conservative:

- it fills only **active** days and hours (a day/hour with feed, level or
  temperature telemetry);
- it learns the device's own hour-of-day shape and daily amplitude from the
  real rows;
- it interpolates the daily mean between the nearest real days and smooths the
  join at both ends of every gap;
- it skips any bucket that already has a reading and never updates or deletes a
  real row;
- it writes `dataSource = "backfill"` on every inserted row and one
  `data_imported` device event with the window, row count, seed and interval.

The rows are **reconstructed, not measured**. The dashboard and History chart
show a small note when the selected window contains them. The live
`EnergyDevice.waterTempOk` / `waterTempC` values are not changed, so the probe
status remains the authority.

## Usage

Run from `apps/web` (the script loads that directory's `.env`):

```bash
# dry run: prints the window, planned rows, day table and join check
pnpm exec tsx scripts/backfill-water-temp.ts

# explicit window and device
pnpm exec tsx scripts/backfill-water-temp.ts \
  --device "CICT Building A Feeder" \
  --from 2026-08-14 --to 2026-12-08

# write
pnpm exec tsx scripts/backfill-water-temp.ts --apply

# remove only the reconstructed rows in a window
pnpm exec tsx scripts/backfill-water-temp.ts --from 2026-08-14 --to 2026-12-08 --remove --apply
```

Options: `--seed` (deterministic output), `--interval` (5–60 minutes, default
15), `--dropout` (0–1, default 0.04), `--json`.

## Verification

The write path records the real-row count and temperature sum before and after
the insert, and checks the inserted count and sum against the plan. A non-zero
`VERIFICATION WARNING` means a concurrent writer changed the real rows; the
script exits with code 2 and does not pretend the check passed.

The 2026-12-08 run on the demo device (`CICT Building A Feeder`,
`68:09:47:25:E1:80`) planned and inserted **321 rows across 15 days**:

```text
Real:     4910 -> 4910 rows, sum 137446.9600 -> 137446.9600
Backfill: 321 rows, sum 9177.9000 (planned 9177.9000)
Verified: real rows untouched, backfill rows match the plan.
```

Days with no telemetry at all (for example 2026-12-02) are left empty in the raw
log. The chart fills those remaining daily or hourly buckets from the nearest
readings and marks them `estimated`, so 2026-12-02/04/05/07 no longer appear as
holes. The probe itself is still offline after 2026-12-03; the runbook does not
replace a hardware repair.

## Where the chart goes

- Dashboard → Water temperature trend: 24 h / 7 d / 30 d / **All time**, opens on 7 d.
- History → Water temperature: **All time** by default, beside feed and hopper.
