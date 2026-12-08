# One-day feed-history override

`apps/web/scripts/override-feed-day.ts` corrects a single local day's
`FeedEvent.grams`. It is for a known manual-test day, not routine data.

## The 2026-11-10 correction

The CICT feeder recorded **20 manual dispenses totaling 9,038 g** on
2026-11-10 (5 button × 500 g and 15 dashboard events), against a normal
two-feed day of ~2,000 g. The CICT device is configured for **999.6 g per
feed**, two feeds a day.

The override:

- keeps the first two events (03:29 button, 03:31 dashboard) at **999.6 g** each;
- sets the remaining 18 events to **0 g**;
- sets `dataSource = "adjusted"` on all 20 rows;
- leaves the event rows, IDs and timestamps intact;
- writes one `data_imported` device event with
  `metadata.kind = "feed_day_override"`, the before/after totals and every
  row's before/after grams.

Result: **9,038.00 g → 1,999.20 g**, 20 events, verified. 2026-11-09 and
2026-11-11 were not touched.

The 18 zero-gram rows remain visible in the event log. They are the record of
the manual test, not a second set of feeds.

## Usage

```bash
# dry run for the default day
pnpm exec tsx scripts/override-feed-day.ts --date 2026-11-10

# apply
pnpm exec tsx scripts/override-feed-day.ts --date 2026-11-10 --apply

# restore the original grams from the audit event
pnpm exec tsx scripts/override-feed-day.ts --date 2026-11-10 --restore --apply
```

Options: `--device` (id, MAC or label), `--grams` (target total), `--keep`
(number of events that keep a real amount), `--json`.

## Verification

The apply path re-reads the day after the transaction and fails with code 2 if
the event count changed or the sum does not equal the target. The audit event
is the rollback source; `--restore` uses it to put every `beforeGrams` and
`beforeDataSource` back.

## Caveat

`FeedEvent` is the dispense audit trail and the feed side of FCR. The 18 zero
rows still count as events in any `COUNT(*)` display, even though they add no
grams. If a different day needs the same treatment, run the script with that
date and target; do not hand-edit the table.
