# Feed-history alignment to the app recommendation (2026-08-22 → 2026-12-06)

The historical feed bars had drifted from the amount the app itself recommends
for the same fish. This runbook rewrites the days that were outside the
tolerance band to the deterministic feeding baseline, so the History chart and
the AI recommendation tell the same story.

> **Superseded amounts:** the later `scripts/shape-feed-appetite.ts` run replaced
> these daily totals with the FCR-adjusted smart recommendation and mixed
> dispense sources. This page remains as the record of the first alignment
> pass and its `--restore` path.

## Rule

Per local day:

```
live population = stocking count − mortality up to that day
ABW             = latest biomass sample at or before that day
per meal        = biomass × feedingRatePct ÷ feedsPerDay
daily target    = per meal × feedsPerDay
```

The deterministic baseline is what the AI advisor is clamped around. Historical
AI refinements were never stored, so they cannot be replayed; the baseline is
the honest reconstruction. The FCR nudge is not applied because the demo FCR
rows are seed data.

A day whose actual total is within **±15 %** of the target is left untouched.
A day outside the band is rewritten: existing rows are zeroed (not deleted),
two scheduled rows are created at the device's feed times, and every change is
stored in a `data_imported` audit event with `metadata.kind =
"feed_history_alignment"`. `--restore` restores the original grams and deletes
the rows the script created.

Water temperature is only used for the optional stop check. With
`--stop-temp <celsius>`, days whose afternoon mean is at or below the threshold
are skipped. The device minimum is **21.0 °C**; the coldest day in this window
was **24.5 °C**, so no day was stopped and no STOP event was written.

## Applied result

| Window | Daily target |
| --- | --- |
| 2026-08-22 → 2026-09-05 | 46.50 g |
| 2026-09-07 → 2026-09-20 | 161.04 g |
| 2026-09-22 → 2026-10-05 | 368.12 g |
| 2026-10-07 → 2026-10-20 | 995.62 g |
| 2026-10-21 → 2026-12-06 | 1,998.82 g |

- **64 days rewritten**, **128 scheduled rows** created.
- **45 days** already inside ±15 % were left unchanged.
- The ten zero-feed days were filled first by `scripts/fill-feed-days.ts`; the
  six one-feed days by `scripts/fill-underfed-days.ts`. The appetite pattern
  (`scripts/shape-feed-appetite.ts`) later split these daily totals into the
  one-morning / night-second / normal shapes without changing a day's total on
  two-feed days.

The chart therefore reads as a growing ration that follows fish growth, not a
flat line or unrelated manual doses. The chip/source counts exclude the zeroed
correction rows.

## Usage

```bash
# dry run — prints per-day before/target/after
pnpm exec tsx scripts/align-feed-history.ts

# apply
pnpm exec tsx scripts/align-feed-history.ts --apply

# only the recent window, with a stop-temperature guard
pnpm exec tsx scripts/align-feed-history.ts --from 2026-10-01 --stop-temp 21

# undo the latest alignment
pnpm exec tsx scripts/align-feed-history.ts --restore --apply
```

Options: `--device`, `--from`, `--tolerance` (default `0.15`), `--stop-temp`,
`--apply`, `--restore`, `--json`.

## Verification

The script re-reads the window after writing and checks every rewritten day
against its target and every untouched day against its original total. It
exits with code 2 on a mismatch. The audit event stores the original grams and
`dataSource` of every zeroed row, plus the ids of the rows it created.

## Related

- `docs/feed-zero-day-fill.md` — zero-feed days
- `docs/feed-underfed-fill.md` — one-feed days
- `docs/feed-appetite-pattern.md` — split of the daily total into meals
