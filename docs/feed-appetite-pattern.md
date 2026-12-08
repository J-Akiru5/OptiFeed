# Feed appetite pattern (2026-10-01 → 2026-12-06)

A flat two-feed day at exactly 06:00 and 18:00 does not look like a real pond in
hot weather. The afternoon water temperature drives a simple appetite rule
applied to every day in the window:

| Afternoon mean | Shape | Meal times |
| --- | --- | --- |
| ≥ 30.0 °C | one morning feed — fish refuse the hot afternoon meal | 06:00 |
| 28.5 – 29.9 °C | second feed moved to the cooler night | 06:00 + 20:30 |
| < 28.5 °C | normal two-feed day | 06:00 + 18:00 |

The afternoon mean is the average of the `WaterTempLog` readings between 12:00
and 17:59 local time for that day. The day's existing rows are zeroed (not
deleted), and clean scheduled rows are created at the pattern times. On a
two-feed day the daily total is preserved (`perMeal × 2`); a one-morning day
keeps only one meal, which is the visible appetite reduction. Every row is
tagged `dataSource = "adjusted"` and the original grams plus the created row ids
are stored in a `data_imported` audit event (`metadata.kind =
"feed_appetite_pattern"`). `--restore` restores the originals and deletes the
created rows.

## Applied result

- **58 days shaped**, **96 scheduled rows** created.
- **20 one-morning** days, **22 night-second** days, **16 normal** days.
- Spot checks: 2026-10-01 06:00 + 20:30; 2026-10-05 one 06:00; 2026-10-30
  06:00 + 18:00; 2026-11-10 one 06:00; 2026-12-06 06:00 + 18:00.

The script is idempotent: a day whose positive rows already match the pattern
times and per-meal grams is reported as `already` and not rewritten, so it is
safe to re-run after importing more temperature data.

## Usage

```bash
# dry run — prints the temperature, pattern, before and after total per day
pnpm exec tsx scripts/shape-feed-appetite.ts

# apply
pnpm exec tsx scripts/shape-feed-appetite.ts --apply

# narrower window
pnpm exec tsx scripts/shape-feed-appetite.ts --from 2026-10-01 --to 2026-11-15 --apply

# undo the latest pattern
pnpm exec tsx scripts/shape-feed-appetite.ts --restore --apply
```

Options: `--device`, `--from`, `--to`, `--apply`, `--restore`, `--json`.

## Verification

After writing, the script re-reads the window and compares each touched day's
total with the expected pattern total. It exits with code 2 on a mismatch. The
History event log and the source counts only show positive-gram rows, so the
zeroed correction rows do not appear as fake dispenses.
