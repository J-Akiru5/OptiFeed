# Precision sampling import (Oct 06 → Dec 06, 2026)

The growth page only had samples 5 and 6. The Precision 3.0 sampling workbook
contains three more dates, so the missing samples are imported into
`BiomassLog` + `FishSample` and the growth chart now runs to **Sampling 8**.

Source workbook: `Precision_3_0_Samplings_updated.xlsx` (external, not in the
repository). The workbook has a Manual and a Precision group per date. This
pond is the precision feeder, so only the **Precision Feeding** summary rows and
the matching `Precision_*` sheets are imported. The summary supplies the log
totals; the individual sheet supplies one `FishSample` per fish.

## Skip rule

A sampling date that already has a `BiomassLog` on the same local (Asia/Manila)
date is **skipped untouched**. The import never rewrites existing samples, so
the chart cannot get a duplicate point and previously reviewed data stays as it
was.

## Applied result

| Date | Sampling | Fish | Total | Average | Avg length | Action |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-10-06 | 5 | 30 | 2,105.00 g | 70.17 g | 19.80 cm | skipped (exists) |
| 2026-10-21 | 6 | 30 | 4,208.00 g | 140.27 g | 24.31 cm | skipped (exists) |
| 2026-11-06 | 6 | 30 | 5,638.00 g | 187.93 g | 26.55 cm | created |
| 2026-11-21 | 7 | 30 | 6,572.00 g | 219.07 g | 28.24 cm | created |
| 2026-12-06 | 8 | 30 | 7,505.00 g | 250.17 g | 29.78 cm | created |

Three logs and 90 fish rows were created. Oct 06 and Oct 21 were not touched.

> **August correction:** the workbook's Aug 22 Manual/Precision group labels are
> swapped, so the August log is corrected separately by
> `scripts/swap-august-biomass.ts` (95 g / 3.167 g / 7.96 cm). See
> `docs/august-biomass-swap.md`.
>
> **Final numbering:** `scripts/normalize-biomass-samples.ts` later standardized
> all eight labels to `Data sheet Sampling 1–8` (the imported Nov/Dec rows were
> 7/8/9 with Sampling 6 missing) and corrected the Oct 6 total from 2,096 g to
> 2,105 g. See `docs/biomass-sample-normalization.md`.

## Usage

```bash
# dry run — prints the plan and which dates would be skipped
pnpm exec tsx scripts/import-biomass-samples.ts \
  --file "C:\path\to\Precision_3_0_Samplings_updated.xlsx"

# apply
pnpm exec tsx scripts/import-biomass-samples.ts \
  --file "C:\path\to\Precision_3_0_Samplings_updated.xlsx" --apply

# remove the logs created by the latest import
pnpm exec tsx scripts/import-biomass-samples.ts --restore --apply
```

Options: `--file` (required unless restoring), `--device`, `--apply`,
`--restore`, `--json`. Dates and sampling numbers are fixed by `SAMPLING_NUMBER`
so a re-run cannot renumber the series.

## Verification

After writing, the script re-reads each created log and compares the log totals
and fish-row count with the workbook. It also stores the log ids and fish rows in
a `data_imported` audit event (`metadata.kind = "biomass_sampling_import"`) so
`--restore` can remove exactly what it created.
