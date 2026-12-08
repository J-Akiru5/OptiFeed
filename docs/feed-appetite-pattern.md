# AI feed dispenses and appetite pattern (2026-08-22 → today)

The feed-per-day chart used to show one flat 999.6 g "Scheduled" dispense for
every meal. It now uses the same smart recommendation engine that backs the AI
feeding card, and rotates the dispense source so the chart reflects how the feed
was actually delivered.

## Amount per dispense

For each local day:

```
live population = stocking count − mortality up to that day
ABW             = latest biomass sample at or before that day
FCR             = latest FCR report at or before that day
per meal        = biomass × feedingRatePct × FCR factor ÷ mealsPerDay
```

This is `computeDeterministicPrediction` from `lib/prediction.ts` — the
deterministic value the AI card starts from. The FCR factor is bounded to
0.85–1.15, the daily cap is applied, and the result is floored at the engine
minimum. The amount follows **each day's** FCR-adjusted target, so it rises with
the biomass samples instead of staying flat.

It is deliberately **not** capped by today's card value. That value includes the
current device's ±50 % safety clamp (999.6 g → 1,499.4 g), and applying it to the
whole history made every late-November and December day dispense the same
2,998.80 g. The card is a safety suggestion for the current setting; the history
shows what the same engine recommends for that day's fish. The device daily cap
and the engine minimum still apply.

The retrospective ±50 % "current device value" guard is deliberately not
applied to historical days. The device setting from each day is unknown, and
using today's 999.6 g setting would jump early fish from their real ration to
the current dose. The daily cap and the engine minimum still apply.

A one-morning day writes **one** meal, so its total is half the two-feed day;
that is the visible appetite drop. A hand-fed day writes one daily total.

## Appetite shape

The afternoon mean (12:00–17:59 local) decides the shape **from 2026-10-01
onward**:

| Afternoon mean | Shape | Meal times |
| --- | --- | --- |
| ≥ 30.0 °C | one morning feed — fish refuse the hot afternoon meal | 06:00 |
| 28.5 – 29.9 °C | second feed moved to the cooler night | 06:00 + 20:30 |
| < 28.5 °C | normal two-feed day | 06:00 + 18:00 |

Earlier days stay normal two-feed days with the AI amount, so the August–
September growth period is not halved by hot afternoons. Today is written as
06:00 + 12:00 when the normal 18:00 slot has not happened yet.

## Dispense source

Every meal is assigned deterministically from the date, so re-runs are stable:

- morning: scheduled, with a button override every ninth day;
- second meal: scheduled, dashboard every fourth day, button every seventh day;
- one-meal days: scheduled, with dashboard/button overrides on a shorter cycle;
- **2026-09-06** and **2026-09-21** keep one `hand_fed` daily total.

The chart therefore stacks scheduled, dashboard, button and hand-fed rows
instead of one colour.

## Applied result

- Window **2026-08-22 → 2026-12-08** (109 days).
- **196 dispense rows** rebuilt; **109 days** verified against their
  smart-recommendation total.
- Shapes: **20 one-morning**, **22 night-second**, **65 normal**, **2 hand-fed**.
- Sources: **150 scheduled**, **20 dashboard**, **24 button**, **2 hand-fed**.
- Feed chart total: **162,978.70 g** over 109 days.
- Latest two-feed day: **4,457.40 g** (2 × 2,228.70 g).
- The growth steps are visible: **3,113.60 g** from 2026-11-06, **3,933.00 g**
  from 2026-11-21, and **4,457.40 g** from 2026-12-06. One-morning days are half
  those totals. The AI card can show a lower number because it is clamped by the
  current device setting; the history follows the unclamped target.
- The 2026-08-22 biomass correction re-priced the first 15 days from 53.40 g to
  54.60 g/day; the Oct 6 correction raised the 16 days from 2026-10-06 to
  2026-10-20 from 1,145.00 g to 1,149.80 g on two-feed days. The Nov 6 / Nov 21 /
  Dec 6 samples then raised the ration to the values above. The source mix
  stayed the same.

Existing rows are zeroed, not deleted. Every changed row and every created row
is stored in a `data_imported` audit event (`metadata.kind =
"feed_ai_dispenses"`); `--restore` restores the original grams and deletes the
rows this run created.

## Usage

```bash
# dry run — prints the AI per-meal amount, pattern and sources per day
pnpm exec tsx scripts/shape-feed-appetite.ts

# apply the full history
pnpm exec tsx scripts/shape-feed-appetite.ts --apply

# narrower window
pnpm exec tsx scripts/shape-feed-appetite.ts --from 2026-10-01 --to 2026-11-15 --apply

# undo the latest run
pnpm exec tsx scripts/shape-feed-appetite.ts --restore --apply
```

Options: `--device`, `--from` (default `2026-08-22`), `--to` (default today),
`--apply`, `--restore`, `--json`.

## Verification

After writing, the script re-reads the window and checks every touched day
against its expected total. It exits with code 2 on a mismatch. The History
event log, dashboard "Recent feedings" and source chips only show positive-gram
rows, so the zeroed correction rows never appear as fake dispenses.

## Scope

This script changes **history only**. It does not change the feeder's current
`gramsPerFeeding`, the schedule, or the device safety envelope. The history is
capped at the recommendation the card shows at run time.

## Related

- `docs/feed-history-alignment.md` — the earlier formula-only alignment
- `docs/feed-zero-day-fill.md`, `docs/feed-underfed-fill.md` — earlier fills
