# August 22 sampling group swap

The workbook labels the two **2026-08-22** sampling groups the wrong way round:

- `Manual_Aug22_30` is the **precision** group: 30 fish, **95 g**, **3.167 g**
  average, **7.96 cm** average length.
- `Precision_Aug22_30` is the **manual** group: 30 fish, 106 g, 3.533 g average,
  7.867 cm average length.

The database had imported the `Precision_Aug22_30` sheet, so the August 22
`BiomassLog` held 106 g / 3.533 g / 7.867 cm. Its `avgWeightKg` was also 3.1 g,
a mix of the manual average and the precision total.

`scripts/swap-august-biomass.ts` rewrites that one log from the
`Manual_Aug22_30` sheet:

| Field | Before | After |
| --- | --- | --- |
| Total | 106.00 g | **95.00 g** |
| Average weight | 3.100 g | **3.167 g** |
| Average length | 7.87 cm | **7.96 cm** |
| Fish rows | 30 (Precision sheet) | **30 (Manual sheet)** |
| Batch label | Data sheet Sampling 1 | **Data sheet Sampling 1** |

The temporary `(group swap)` suffix was removed by the later
`scripts/normalize-biomass-samples.ts` pass, which also checks all eight
sampling logs against the workbook. See `docs/biomass-sample-normalization.md`.

No `BiomassLog` is deleted and no other sampling date is touched. The previous
values and all 30 previous fish rows are stored in a `DeviceStateEvent` audit
event (`metadata.kind = "biomass_group_swap"`); `--restore` writes them back.

After the swap, re-run `scripts/shape-feed-appetite.ts` so the 2026-08-22 →
2026-09-05 feed days are repriced from the corrected sample. Those 15 days move
from 53.40 g to **54.60 g per day** because the corrected average weight is
slightly higher.

## Usage

```bash
# dry run
pnpm exec tsx scripts/swap-august-biomass.ts \
  --file "C:\path\to\Precision_3_0_Samplings_updated.xlsx"

# apply
pnpm exec tsx scripts/swap-august-biomass.ts \
  --file "C:\path\to\Precision_3_0_Samplings_updated.xlsx" --apply

# restore the previous August 22 sample
pnpm exec tsx scripts/swap-august-biomass.ts --restore --apply
```

Options: `--file`, `--device`, `--date` (default `2026-08-22`), `--sheet`
(default `Manual_Aug22_30`), `--apply`, `--restore`, `--json`.

## Verification

After applying, the script re-reads the log and checks the fish-row count, total
grams and average weight against the sheet. It exits with code 2 on a mismatch.
The Growth chart then shows **3.2 g** for Sampling 1 and 95 g total in the
Biomass Log.
