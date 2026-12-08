# Biomass sampling normalization (Sampling 1–8)

`scripts/normalize-biomass-samples.ts` compares every Precision sampling log
with the workbook and rewrites only what differs.

## Mapping

The workbook's August 22 group labels are swapped, so Sampling 1 comes from
`Manual_Aug22_30`. The other seven come from the `Precision_*` sheets.

| Sampling | Date | Sheet | Correct label |
| --- | --- | --- | --- |
| 1 | 2026-08-22 | `Manual_Aug22_30` | Data sheet Sampling 1 |
| 2 | 2026-09-06 | `Precision_Sep06` | Data sheet Sampling 2 |
| 3 | 2026-09-21 | `Precision_Sep21_30` | Data sheet Sampling 3 |
| 4 | 2026-10-06 | `Precision_Oct06_30` | Data sheet Sampling 4 |
| 5 | 2026-10-21 | `Precision_Oct21` | Data sheet Sampling 5 |
| 6 | 2026-11-06 | `Precision_Nov06_30` | Data sheet Sampling 6 |
| 7 | 2026-11-21 | `Precision_Nov21_30` | Data sheet Sampling 7 |
| 8 | 2026-12-06 | `Precision_Dec06_30` | Data sheet Sampling 8 |

Before this pass the imported Nov/Dec labels were `Sampling 7/8/9`, so Sampling
6 was missing; the labels are now sequential 1–8.

## What was wrong

- **Oct 6 total:** the log held **2,096 g**; the workbook precision sheet is
  **2,105 g**. The log values and all 30 fish rows were replaced from the sheet.
- **Batch labels:** the temporary `(group swap)` suffix is removed and the
  Nov/Dec labels are renumbered to 6/7/8.
- **Fish rows:** every log's individual fish rows are compared with the sheet;
  a mismatch replaces the rows for that log only.
- **Display average:** the batch detail header divided a kilogram total that had
  already been rounded to 3 decimals, so 95 g / 30 fish showed **3.0 g** while
  the card showed **3.2 g**. It now divides the unrounded total and keeps six
  decimals, and the batch page shows total weight in grams and length to two
  decimals.

## Verified result

| Sampling | Total | Average | Length | Fish |
| --- | --- | --- | --- | --- |
| 1 | 95 g | 3.2 g | 7.96 cm | 30 |
| 2 | 339 g | 11.3 g | 11.98 cm | 30 |
| 3 | 775 g | 25.8 g | 14.80 cm | 30 |
| 4 | 2,105 g | 70.2 g | 19.80 cm | 30 |
| 5 | 4,208 g | 140.3 g | 24.31 cm | 30 |
| 6 | 5,638 g | 187.9 g | 26.55 cm | 30 |
| 7 | 6,572 g | 219.1 g | 28.24 cm | 30 |
| 8 | 7,505 g | 250.2 g | 29.78 cm | 30 |

The script re-reads every changed log after writing and checks the total,
average, length, label and fish-row sum. It exits with code 2 on a mismatch.

## Usage

```bash
# dry run — shows every date, before/after total and the action
pnpm exec tsx scripts/normalize-biomass-samples.ts \
  --file "C:\path\to\Precision_3_0_Samplings_updated.xlsx"

# apply
pnpm exec tsx scripts/normalize-biomass-samples.ts \
  --file "C:\path\to\Precision_3_0_Samplings_updated.xlsx" --apply

# undo the latest normalization
pnpm exec tsx scripts/normalize-biomass-samples.ts --restore --apply
```

Options: `--file`, `--device`, `--apply`, `--restore`, `--json`.

The previous label, totals and fish rows are stored in a `DeviceStateEvent`
audit (`metadata.kind = "biomass_sample_normalize"`). No `BiomassLog` is deleted.

## After normalizing

The feed history uses the latest biomass sample at or before each day, so run
`scripts/shape-feed-appetite.ts --apply` afterwards to reprice the affected
days. The Oct 6 correction moved the 16 days from 2026-10-06 to 2026-10-20 from
1,145.00 g to 1,149.80 g on two-feed days (572.50 g to 574.90 g on one-feed
days).
