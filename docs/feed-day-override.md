# One-day feed-history override

`apps/web/scripts/override-feed-day.ts` corrects a single local day's
`FeedEvent.grams`. It is for a known manual-test day, not routine data.

## Corrected days

| Day | Before | After | Kept rows | Zeroed |
| --- | --- | --- | --- | --- |
| 2026-11-10 | 9,038.00 g / 20 events | **1,999.20 g** | 03:29 button 999.6 + 03:31 dashboard 999.6 | 18 |
| 2026-11-11 | 4,997.05 g / 5 button | **1,999.20 g** | first two button feeds 999.6 each | 3 |
| 2026-11-19 | 3,997.83 g / 3 button + 1 scheduled | **1,999.20 g** | scheduled 999.6 + first button 999.6 | 2 |

The script **prefers scheduled feeds** when choosing the kept rows. Without
that, 2026-11-19 would have zeroed its only scheduled feed.

For every corrected day:

- the kept rows are set to **999.6 g** each (two feeds = 1,999.2 g);
- the remaining rows are set to **0 g**;
- all changed rows are tagged `dataSource = "adjusted"`;
- the event IDs and timestamps are unchanged;
- one `data_imported` device event stores
  `metadata.kind = "feed_day_override"`, the before/after totals, the source
  totals and every row's before/after grams.

Adjacent days were not touched. The feed-per-day chart shows 1,999.2 g for
each corrected day; the 30-day source table shows 11-10 dashboard 999.6 +
button 999.6, 11-11 button 1,999.2, and 11-19 scheduled 999.6 + button 999.6.

## Usage

```bash
# dry run
pnpm exec tsx scripts/override-feed-day.ts --date 2026-11-11

# apply
pnpm exec tsx scripts/override-feed-day.ts --date 2026-11-11 --apply

# restore that day from its audit event
pnpm exec tsx scripts/override-feed-day.ts --date 2026-11-11 --restore --apply
```

Options: `--device` (id, MAC or label), `--grams` (target total), `--keep`
(number of events that keep a real amount, scheduled feeds preferred),
`--json`.

## Verification

The apply path re-reads the day after the transaction and fails with code 2 if
the event count changed or the sum does not equal the target. The audit event
is the rollback source; `--restore` puts every `beforeGrams` and
`beforeDataSource` back.

## Caveat

`FeedEvent` is the dispense audit trail and the feed side of FCR. The zeroed
rows still count as events in any `COUNT(*)` display, even though they add no
grams. If another day needs the same treatment, run the script with that date
and target; do not hand-edit the table.
