# Zero-day feed fill (2026-11-09 → 2026-12-08)

The 30-day feed chart had ten days with no `FeedEvent` rows:

`2026-11-21`, `2026-11-23`, `2026-11-30`, `2026-12-02`, `12-03`, `12-04`,
`12-05`, `12-06`, `12-07`, `12-08`.

The owner chose to **write real scheduled events** rather than leave the bars
empty or use a chart-only estimate. `scripts/fill-feed-days.ts` created:

- **20 `FeedEvent` rows**, two per zero day;
- `source = "scheduled"`, `grams = 999.6`, `dataSource = "adjusted"`;
- event ids `fill-feed-YYYYMMDD-HH00`;
- 06:00 and 18:00 Asia/Manila on historical days;
- 06:00 and 12:00 on 2026-12-08, because the 18:00 slot was in the future;
- one `data_imported` audit event with
  `metadata.kind = "feed_zero_day_fill"` and every created row id.

Result: **19,992.00 g** of scheduled feed added across the ten days; each day
now totals **1,999.20 g**. Days that already had a feed event were not touched.

## What this changes

`FeedEvent` is the dispense audit trail, so the feed-per-day chart, the event
log, the feed totals and the feed side of FCR all include these rows. They are
synthetic history for a demo gap, tagged and audited, not device measurements.

## Usage

```bash
# dry run over the default window
pnpm exec tsx scripts/fill-feed-days.ts

# apply
pnpm exec tsx scripts/fill-feed-days.ts --apply

# remove exactly the rows created by the latest fill
pnpm exec tsx scripts/fill-feed-days.ts --restore --apply
```

Options: `--device`, `--from`, `--to`, `--grams` (per zero day), `--json`.

## Verification

The apply path re-reads the window and checks:

- every zero day now matches its planned target;
- every non-zero day is unchanged from before the fill.

It exits with code 2 on a mismatch. `--restore` deletes the audited ids and
writes a `feed_zero_day_fill_restore` audit row.

## Related

The 2026-11-10, 11-11 and 11-19 manual-test corrections are in
`docs/feed-day-override.md`. Those use the same `dataSource = "adjusted"`
convention and their own audit kind.
