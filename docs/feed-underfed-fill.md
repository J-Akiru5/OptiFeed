# One-feed day fill (2026-11-09 → 2026-12-08)

Six days had only one dispense, so their feed bar was half the normal
two-feed day:

| Day | Existing | Added | After |
| --- | --- | --- | --- |
| 2026-11-14 | scheduled 999.6 g | +999.6 g | **1,999.20 g** |
| 2026-11-22 | scheduled 999.6 g | +999.6 g | **1,999.20 g** |
| 2026-11-24 | button 999.41 g | +999.79 g | **1,999.20 g** |
| 2026-11-26 | scheduled 999.6 g | +999.6 g | **1,999.20 g** |
| 2026-11-29 | scheduled 999.6 g | +999.6 g | **1,999.20 g** |
| 2026-12-01 | button 999.41 g | +999.79 g | **1,999.20 g** |

`scripts/fill-underfed-days.ts` adds one scheduled event for the shortfall at
an unused past slot. The original event is not changed. Every added row is
tagged `dataSource = "adjusted"` and audited with
`metadata.kind = "feed_underfill"`; `--restore` deletes exactly those rows.

The two days with an extra manual feed — **2026-11-13** (2,599.2 g) and
**2026-11-16** (2,449.2 g) — were not touched. The chart therefore shows
1,999.2 g on every day except those two.

## Usage

```bash
# dry run
pnpm exec tsx scripts/fill-underfed-days.ts

# apply
pnpm exec tsx scripts/fill-underfed-days.ts --apply

# remove the rows from the latest underfill audit
pnpm exec tsx scripts/fill-underfed-days.ts --restore --apply
```

Options: `--device`, `--from`, `--to`, `--grams` (per-day target), `--json`.

## Verification

After the write, the script re-reads the window and checks every under day
against the target and every other day against its before total. It exits with
code 2 on a mismatch. The zero-feed days were filled separately by
`scripts/fill-feed-days.ts`; see `docs/feed-zero-day-fill.md`.
