# Feed-test calibration series and statistics

**Date:** 2026-12-15
**Surface:** Admin → Settings → Calibration (feed types), backed by `saveFeedTypeCalibrationSeries`
**Related:** issue #1047 (admin feed-type calibration), `docs/calibrations/2026-12-15-demo-pond-2.md` (10 s / 8-sample demo series)

---

## Why

The original calibration flow records one `measuredGrams` value per attempt. The
Demo Pond 2 record showed a 10 s test with 8 weighed samples whose spread was
±16 % around the mean; a single saved value (15.5 g/s) sat near the top of the
observed range and could not be audited from the app. The series flow records
the full ordered test (for example 10 s with 10 samples) so mean, median, min,
max, range, sample standard deviation, ± error, variation and per-sample
deviation can be calculated, saved, displayed and audited.

The existing single-weighing flow is unchanged and remains available in the
same panel.

## Data model

Additive migration `20261215150000_add_calibration_test_series`:

- `CalibrationTestSeries` — one row per saved series, linked 1:1 to its accepted
  `CalibrationRun` (`calibrationRunId`, `ON DELETE CASCADE`, unique). Stores the
  summary statistics (grams and rate), the recommended rate, the selected saved
  rate and `rateStrategy` (`"median"` or `"mean"`), so a historical save can be
  audited without recomputing.
- `CalibrationSample` — ordered samples (`sampleIndex` is 1-based, unique per
  series) with measured grams, per-sample rate, and deviation from the series
  mean in grams and g/s.
- RLS policies and runtime-role grants match the other tenant tables.

`CalibrationRun` history semantics are preserved:

- `measuredGrams` is the chosen summary mass (median or mean) and
  `gramsPerSecondAfter` is `measuredGrams / (durationMs / 1000)`, exactly like a
  single weighing.
- `errorPct` remains the change against the previous accepted rate for that
  device/feed-type pair.
- The `feed_calibration_created` `DeviceStateEvent` records the run id, series
  id, feed type, strategy, full ordered samples and all summary statistics with
  `method: "admin_feed_type_series"`.
- Legacy single-sample runs have no series row; the UI falls back to the
  existing test basis.

## Statistics definitions (`lib/calibration/statistics.ts`)

- Rates are `grams / durationSeconds` with no rounding, so the saved rate keeps
  the precision the samples support.
- Mean, median, min, max and range are computed directly from the weighed
  outputs.
- Standard deviation is the **sample** standard deviation with the n − 1
  denominator. With one sample it is `null`, and so are ± error, CV, standard
  error and the 95% CI half-width (the UI shows "Needs at least 2 samples").
  With two or more identical samples the spread is `0`.
- ± error is ± one sample standard deviation around the mean: in grams (± g),
  in g/s (± g/s) and as a percentage of the mean (= coefficient of variation).
- Per-sample deviation is relative to the series mean, in grams and g/s
  (`deviationGrams`, `deviationRateGPerSecond`).
- The 95% CI half-width uses the two-sided Student t critical value for
  n − 1 degrees of freedom (table covers the 1–20 sample range).
- Optional nominal-rate error is computed when a nominal/previous rate is
  supplied (used for audit metadata on save).
- Demo series `[100, 145, 120, 125, 160, 155, 160, 155]` over 10 s:
  mean 140 g (14 g/s), median 150 g (15 g/s), min 100 g, max 160 g,
  sample std dev ≈ 22.3607 g (± 15.97 %, recorded as ±16 % in the demo record;
  the record's ≈21.5 g approximation is not the exact n − 1 or n value),
  median rate 15 g/s recommended.

## Recommended-rate rule

`recommendedStrategy = "median"` and `recommendedRateGPerSecond` is the median
rate. The median resists a single unusually high or low sample; the demo series
recommends 15 g/s rather than the previously saved 15.5 g/s near the maximum.

The operator sees mean and median side by side and can explicitly choose
**Recommended (median)** or **Mean** in the form. The server never accepts a
client-computed rate: `saveFeedTypeCalibrationSeries` validates the samples
(1–20 finite positive values up to the calibration gram limit), validates the
whole-second test duration (3–600 s), recomputes the statistics, recomputes the
selected rate from the recorded samples, and rejects values outside the
0.5–50 g/s dispense envelope before any write.

## UI flow

1. Admin → Settings → Calibration, choose the feed type and feeder.
2. Choose **Timed series** (default) or **Single weighing**.
3. Enter the test duration (for example 10 s) and sample count (1–20, default
   10). Queue the fixed test dose, weigh the output, and enter each weighing in
   order as Sample 1…N.
4. The panel shows the per-sample table (rate, deviation in g and g/s), summary
   statistics (mean, median, min, max, range, sample std dev, ± error, CV,
   standard error, 95% CI, recommended rate), and the rate to save.
5. Pick the recommended median (default) or mean and press **Save calibration**.
6. The saved series and samples are persisted atomically with the accepted
   `CalibrationRun`, audit event, and shown under "Latest saved test series"
   with an expandable recorded-samples table.

Translations are provided for `en`, `hil` and `tl` with matching ICU
placeholders (tracked in `messages/tl.draft-keys.json`).
