/*
  Native (host) tests for the pure 1.6.0 safety and filter modules.

  Run with:  pio test -d firmware -e native
  No board, no network, no database. The tests cover the rules that the field
  evidence in docs/hardware/2026-10-28-cict-pin-map-and-health.md demands:
  spike rejection, persistence, hysteresis, the dispense gap/hourly/daily caps,
  safe-mode entry and exit, and the noisy-button disable.
*/
#include <unity.h>

#include <math.h>

#include "../../firmware-main/filters.h"
#include "../../firmware-main/safety.h"
#include "../../firmware-main/status.h"

using namespace fw;

void setUp(void) {}
void tearDown(void) {}

// ---------------------------------------------------------------- helpers

static HopperFilter::Config hopperConfig(unsigned long holdMs = 0) {
  HopperFilter::Config cfg;
  cfg.emptyCm = 30.0f;
  cfg.fullCm = 5.0f;
  cfg.rejectBelowCm = 2.0f;
  cfg.rejectAboveMarginCm = 10.0f;
  cfg.emaAlpha = 1.0f;  // deterministic: no smoothing lag in the tests
  cfg.jumpPct = 15.0f;
  cfg.persistCycles = 3;
  cfg.lowPct = 20.0f;
  cfg.refillMarginPct = 10.0f;
  cfg.stateHoldMs = holdMs;
  return cfg;
}

// One cycle of five identical samples.
static HopperFilter::Result cycle(HopperFilter &filter, float cm, unsigned long nowMs) {
  const float samples[5] = {cm, cm, cm, cm, cm};
  return filter.update(samples, 5, nowMs);
}

// 20 cm on a 5..30 cm hopper is 60 %.
static const float kSixtyPctCm = 20.0f;
// 18 cm is 48 %.
static const float kFortyEightPctCm = 18.0f;
// 29 cm is 4 %.
static const float kFourPctCm = 29.0f;
// 5 cm is 100 %.
static const float kFullCm = 5.0f;

// ---------------------------------------------------------------- filters

void test_median_rejects_empty_and_sorts(void) {
  const float values[5] = {30.0f, 18.0f, -1.0f, 0.5f, 19.0f};
  float out = 0.0f;
  TEST_ASSERT_TRUE(medianOf(values, 5, out));
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 18.0f, out);

  TEST_ASSERT_FALSE(medianOf(values, 0, out));
  TEST_ASSERT_FALSE(medianOf(nullptr, 3, out));
}

void test_temperature_rejects_library_sentinels(void) {
  TEST_ASSERT_FALSE(temperaturePlausible(-127.0f));  // DEVICE_DISCONNECTED_C
  TEST_ASSERT_FALSE(temperaturePlausible(85.0f));    // power-on reset value
  TEST_ASSERT_FALSE(temperaturePlausible(0.0f));
  TEST_ASSERT_FALSE(temperaturePlausible(50.0f));
  TEST_ASSERT_FALSE(temperaturePlausible(-5.0f));
  TEST_ASSERT_FALSE(temperaturePlausible(NAN));
  TEST_ASSERT_TRUE(temperaturePlausible(28.4f));
  TEST_ASSERT_TRUE(temperaturePlausible(0.5f));
}

void test_hopper_first_valid_cycle_reports_its_percentage(void) {
  HopperFilter filter;
  filter.configure(hopperConfig());
  const HopperFilter::Result r = cycle(filter, kFortyEightPctCm, 1000);
  TEST_ASSERT_TRUE(r.valid);
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 48.0f, r.percent);
  TEST_ASSERT_FALSE(r.low);
  TEST_ASSERT_TRUE(filter.hasReading());
}

void test_hopper_rejects_a_cycle_of_spikes_and_keeps_the_last_reading(void) {
  HopperFilter filter;
  filter.configure(hopperConfig());
  const HopperFilter::Result first = cycle(filter, kFortyEightPctCm, 1000);
  TEST_ASSERT_TRUE(first.valid);

  // A zero-length echo (-1) and out-of-range distances must not become 0 %.
  const float spikes[5] = {-1.0f, 0.0f, 1.5f, 41.0f, -1.0f};
  const HopperFilter::Result spike = filter.update(spikes, 5, 2000);
  TEST_ASSERT_FALSE(spike.valid);
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 48.0f, spike.percent);
  TEST_ASSERT_FALSE(spike.low);

  // And the next good cycle is unaffected.
  const HopperFilter::Result again = cycle(filter, kFortyEightPctCm, 3000);
  TEST_ASSERT_TRUE(again.valid);
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 48.0f, again.percent);
}

void test_hopper_ignores_a_few_samples_of_which_most_are_implausible(void) {
  HopperFilter filter;
  filter.configure(hopperConfig());
  cycle(filter, kFortyEightPctCm, 1000);

  // Only two plausible samples: below the three-sample minimum, so unknown.
  const float mixed[5] = {18.0f, 18.0f, -1.0f, 0.0f, 60.0f};
  const HopperFilter::Result r = filter.update(mixed, 5, 2000);
  TEST_ASSERT_FALSE(r.valid);
}

void test_hopper_persistence_needs_three_cycles_for_a_big_jump(void) {
  HopperFilter filter;
  filter.configure(hopperConfig());
  cycle(filter, kFortyEightPctCm, 1000);

  // 48 % -> 4 % is a 44-point jump: the first two cycles keep the old value.
  const HopperFilter::Result first = cycle(filter, kFourPctCm, 2000);
  const HopperFilter::Result second = cycle(filter, kFourPctCm, 3000);
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 48.0f, first.percent);
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 48.0f, second.percent);

  // The third consecutive cycle is believed.
  const HopperFilter::Result third = cycle(filter, kFourPctCm, 4000);
  TEST_ASSERT_TRUE(third.valid);
  TEST_ASSERT_TRUE(third.low);
  TEST_ASSERT_TRUE(third.stateChanged);
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 4.0f, third.percent);
}

void test_hopper_alternating_flap_never_changes_state(void) {
  HopperFilter filter;
  filter.configure(hopperConfig());
  cycle(filter, kFortyEightPctCm, 1000);

  unsigned long now = 2000;
  for (int i = 0; i < 20; i++) {
    const HopperFilter::Result r = cycle(filter, (i % 2 == 0) ? kFourPctCm : kFortyEightPctCm, now);
    TEST_ASSERT_FALSE(r.low);
    TEST_ASSERT_FLOAT_WITHIN(0.01f, 48.0f, r.percent);
    now += 1000;
  }
}

void test_hopper_hysteresis_holds_low_inside_the_band(void) {
  HopperFilter filter;
  filter.configure(hopperConfig());
  cycle(filter, kFortyEightPctCm, 1000);

  for (int i = 0; i < 3; i++) cycle(filter, kFourPctCm, 2000 + (unsigned long)i * 1000);
  TEST_ASSERT_TRUE(filter.hasReading());

  // 28 cm is 8 %... climb into the band (25 %): still low, reported at the cap.
  const float bandCm = 23.75f;  // (30 - 23.75) / 25 = 25 %
  HopperFilter::Result r = cycle(filter, bandCm, 6000);
  r = cycle(filter, bandCm, 7000);
  r = cycle(filter, bandCm, 8000);
  TEST_ASSERT_TRUE(r.low);
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 20.0f, r.percent);
  TEST_ASSERT_FALSE(r.stateChanged);

  // Refill to 100 %: leaves low only because it is above threshold + 10.
  for (int i = 0; i < 3; i++) r = cycle(filter, kFullCm, 9000 + (unsigned long)i * 1000);
  TEST_ASSERT_FALSE(r.low);
  TEST_ASSERT_TRUE(r.refilled);
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 100.0f, r.percent);
}

void test_hopper_state_change_waits_for_the_hold_time(void) {
  HopperFilter filter;
  filter.configure(hopperConfig(10UL * 60UL * 1000UL));
  cycle(filter, kFortyEightPctCm, 1000);

  // Three cycles agree on 4 %, but the 10-minute hold has not elapsed.
  HopperFilter::Result r = cycle(filter, kFourPctCm, 2000);
  TEST_ASSERT_FALSE(r.low);
  r = cycle(filter, kFourPctCm, 3000);
  TEST_ASSERT_FALSE(r.low);
  r = cycle(filter, kFourPctCm, 4000);
  TEST_ASSERT_FALSE(r.low);

  // Still inside the hold.
  r = cycle(filter, kFourPctCm, 599999);
  TEST_ASSERT_FALSE(r.low);

  // Once the hold passes the state flips exactly once.
  r = cycle(filter, kFourPctCm, 601001);
  TEST_ASSERT_TRUE(r.low);
  TEST_ASSERT_TRUE(r.stateChanged);
  r = cycle(filter, kFourPctCm, 602001);
  TEST_ASSERT_TRUE(r.low);
  TEST_ASSERT_FALSE(r.stateChanged);
}

void test_hopper_never_reports_a_zero_for_an_invalid_first_cycle(void) {
  HopperFilter filter;
  filter.configure(hopperConfig());
  const float invalid[5] = {-1.0f, -1.0f, -1.0f, -1.0f, -1.0f};
  const HopperFilter::Result r = filter.update(invalid, 5, 1000);
  TEST_ASSERT_FALSE(r.valid);
  TEST_ASSERT_FALSE(filter.hasReading());
}

// ---------------------------------------------------------------- dispense gate

void test_dispense_gate_gap_between_any_two_dispenses(void) {
  DispenseGate gate;
  DispenseLimits limits;
  limits.minGapMs = 10000UL;
  limits.maxPerHour = 6;
  limits.maxGramsPerDose = 1000.0f;
  limits.maxGramsPerDay = 5000.0f;
  limits.maxDispenseMs = 300000UL;
  gate.configure(limits);

  TEST_ASSERT_TRUE(gate.evaluate(1000, 100.0f, 25000UL, 0.0f) == Refusal::NONE);
  gate.recordStart(1000);

  TEST_ASSERT_TRUE(gate.evaluate(2000, 100.0f, 25000UL, 0.0f) == Refusal::TOO_SOON);
  TEST_ASSERT_TRUE(gate.evaluate(10999, 100.0f, 25000UL, 0.0f) == Refusal::TOO_SOON);
  TEST_ASSERT_TRUE(gate.evaluate(11000, 100.0f, 25000UL, 0.0f) == Refusal::NONE);
}

void test_dispense_gate_hourly_ceiling(void) {
  DispenseGate gate;
  DispenseLimits limits;
  limits.minGapMs = 0;
  limits.maxPerHour = 6;
  gate.configure(limits);

  for (int i = 0; i < 6; i++) {
    const unsigned long now = 1000 + (unsigned long)i * 20000;
    TEST_ASSERT_TRUE(gate.evaluate(now, 50.0f, 12500UL, 0.0f) == Refusal::NONE);
    gate.recordStart(now);
  }
  TEST_ASSERT_TRUE(gate.evaluate(130000, 50.0f, 12500UL, 0.0f) == Refusal::HOURLY_LIMIT);

  // An hour after the first one the oldest slot no longer counts: at 1 h + 1 s
  // only five remain... but six were recorded, so one left the window.
  TEST_ASSERT_TRUE(gate.evaluate(1000 + 3600000UL + 1UL, 50.0f, 12500UL, 0.0f) == Refusal::NONE);
}

void test_dispense_gate_daily_cap_and_absolute_limits(void) {
  DispenseGate gate;
  DispenseLimits limits;
  limits.minGapMs = 0;
  limits.maxPerHour = 100;
  limits.maxGramsPerDose = 1000.0f;
  limits.maxGramsPerDay = 5000.0f;
  limits.maxDispenseMs = 300000UL;
  gate.configure(limits);

  TEST_ASSERT_TRUE(gate.evaluate(1000, 0.0f, 0UL, 0.0f) == Refusal::GRAMS_OUT_OF_RANGE);
  TEST_ASSERT_TRUE(gate.evaluate(1000, 1001.0f, 1000UL, 0.0f) == Refusal::GRAMS_OUT_OF_RANGE);
  TEST_ASSERT_TRUE(gate.evaluate(1000, 100.0f, 300001UL, 0.0f) == Refusal::DOSE_TOO_LONG);
  TEST_ASSERT_TRUE(gate.evaluate(1000, 100.0f, 25000UL, 4950.0f) == Refusal::DAILY_CAP);
  TEST_ASSERT_TRUE(gate.evaluate(1000, 100.0f, 25000UL, 4900.0f) == Refusal::NONE);
}

void test_dispense_gate_zero_daily_and_hourly_are_unlimited(void) {
  DispenseGate gate;
  DispenseLimits limits;
  limits.minGapMs = 1000UL;  // the widened 1 s minimum gap
  limits.maxPerHour = 0;     // 0 = unlimited
  limits.maxGramsPerDose = 14400.0f;
  limits.maxGramsPerDay = 0.0f;  // 0 = unlimited
  limits.maxDispenseMs = 3600000UL;
  limits.minPulseMs = 250UL;
  gate.configure(limits);

  // Daily and hourly checks are skipped; a long relay up to the configured cap
  // is accepted even with a huge day already dispensed.
  TEST_ASSERT_EQUAL_INT((int)Refusal::NONE,
                        (int)gate.evaluate(1000, 14400.0f, 3600000UL, 1000000.0f));
  TEST_ASSERT_EQUAL_INT((int)Refusal::DOSE_TOO_LONG,
                        (int)gate.evaluate(1000, 14400.0f, 3600001UL, 1000000.0f));
  TEST_ASSERT_EQUAL_INT((int)Refusal::DOSE_TOO_SHORT,
                        (int)gate.evaluate(1000, 100.0f, 249UL, 1000000.0f));

  // min gap always applies, even with both limits unlimited.
  for (int i = 0; i < 10; i++) gate.recordStart(1000 + (unsigned long)i * 1000UL);
  TEST_ASSERT_EQUAL_INT((int)Refusal::TOO_SOON,
                        (int)gate.evaluate(10999, 100.0f, 25000UL, 1000000.0f));
  TEST_ASSERT_EQUAL_INT((int)Refusal::NONE,
                        (int)gate.evaluate(11000, 100.0f, 25000UL, 1000000.0f));
}

void test_dispense_gate_zero_gap_relay_pulse_are_unlimited(void) {
  DispenseGate gate;
  DispenseLimits limits;
  limits.minGapMs = 0;
  limits.maxPerHour = 0;
  limits.maxGramsPerDose = 1.0e9f;
  limits.maxGramsPerDay = 0.0f;
  limits.maxDispenseMs = 0;
  limits.minPulseMs = 0;
  gate.configure(limits);

  // A 1-hour, 50 kg dose is accepted when every limit is the 0 sentinel.
  TEST_ASSERT_EQUAL_INT(
      (int)Refusal::NONE,
      (int)gate.evaluate(1000, 50000.0f, 3600000UL, 100000.0f));
  gate.recordStart(1000);
  // Back-to-back and a 1 ms pulse are also accepted with all three disabled.
  TEST_ASSERT_EQUAL_INT((int)Refusal::NONE,
                        (int)gate.evaluate(1000, 1.0f, 1UL, 100000.0f));

  // Positive values still enforce the relay, pulse and gap guards.
  limits.minGapMs = 5000;
  limits.maxDispenseMs = 1000000;
  limits.minPulseMs = 10;
  gate.configure(limits);
  TEST_ASSERT_EQUAL_INT((int)Refusal::TOO_SOON,
                        (int)gate.evaluate(2000, 100.0f, 25000UL, 0.0f));
  TEST_ASSERT_EQUAL_INT((int)Refusal::DOSE_TOO_LONG,
                        (int)gate.evaluate(20000, 100.0f, 1000001UL, 0.0f));
  TEST_ASSERT_EQUAL_INT((int)Refusal::DOSE_TOO_SHORT,
                        (int)gate.evaluate(20000, 100.0f, 9UL, 0.0f));
}

void test_dispense_gate_hourly_ceiling_up_to_sixty(void) {
  DispenseGate gate;
  DispenseLimits limits;
  limits.minGapMs = 0;
  limits.maxPerHour = 60;
  limits.maxGramsPerDose = 1000.0f;
  limits.maxGramsPerDay = 5000.0f;
  limits.maxDispenseMs = 300000UL;
  gate.configure(limits);
  TEST_ASSERT_EQUAL_UINT16(60, limits.maxPerHour);

  // 60 starts inside one rolling hour are accepted, the 61st is refused.
  for (int i = 0; i < 60; i++) {
    const unsigned long now = 1000 + (unsigned long)i * 50000UL;
    TEST_ASSERT_EQUAL_INT((int)Refusal::NONE,
                          (int)gate.evaluate(now, 50.0f, 12500UL, 0.0f));
    gate.recordStart(now);
  }
  const unsigned long lastStart = 1000 + 59UL * 50000UL;
  TEST_ASSERT_EQUAL_UINT16(60, gate.dispensesLastHour(lastStart));
  TEST_ASSERT_EQUAL_INT((int)Refusal::HOURLY_LIMIT,
                        (int)gate.evaluate(lastStart + 1000UL, 50.0f, 12500UL, 0.0f));

  // The history covers the whole 60-dose envelope: after the first start
  // leaves the rolling hour, one new dose is allowed again.
  const unsigned long later = 1000 + 3600000UL;
  TEST_ASSERT_EQUAL_UINT16(59, gate.dispensesLastHour(later));
  TEST_ASSERT_EQUAL_INT((int)Refusal::NONE,
                        (int)gate.evaluate(later, 50.0f, 12500UL, 0.0f));
}

void test_dispense_gate_calibration_exception(void) {
  DispenseGate gate;
  DispenseLimits normal;
  normal.minGapMs = 0;
  normal.maxPerHour = 6;
  normal.maxGramsPerDose = 1000.0f;
  normal.maxGramsPerDay = 5000.0f;
  normal.maxDispenseMs = 300000UL;
  gate.configure(normal);

  DispenseLimits calibration = normal;
  calibration.maxGramsPerDose = 5000.0f;
  calibration.maxDispenseMs = 600000UL;

  // A 10-minute, 5 kg dose is refused by the normal gate...
  TEST_ASSERT_TRUE(gate.evaluate(1000, 5000.0f, 600000UL, 0.0f) == Refusal::GRAMS_OUT_OF_RANGE);
  // ...and allowed only when the calibration limits are passed explicitly.
  TEST_ASSERT_TRUE(gate.evaluate(1000, 5000.0f, 600000UL, 0.0f, calibration) == Refusal::NONE);
  // The calibration ceiling is still a ceiling.
  TEST_ASSERT_TRUE(gate.evaluate(1000, 5000.1f, 600000UL, 0.0f, calibration) ==
                   Refusal::GRAMS_OUT_OF_RANGE);
  TEST_ASSERT_TRUE(gate.evaluate(1000, 5000.0f, 600001UL, 0.0f, calibration) ==
                   Refusal::DOSE_TOO_LONG);
}

void test_refusal_reasons_match_the_server_contract(void) {
  TEST_ASSERT_EQUAL_STRING("too_soon", refusalReason(Refusal::TOO_SOON));
  TEST_ASSERT_EQUAL_STRING("hourly_limit", refusalReason(Refusal::HOURLY_LIMIT));
  TEST_ASSERT_EQUAL_STRING("safe_mode", refusalReason(Refusal::SAFE_MODE));
  TEST_ASSERT_EQUAL_STRING("relay_overrun", refusalReason(Refusal::RELAY_OVERRUN));
  TEST_ASSERT_EQUAL_STRING("daily_gram_cap_exceeded", refusalReason(Refusal::DAILY_CAP));
  TEST_ASSERT_EQUAL_STRING("dose_time_exceeds_cap", refusalReason(Refusal::DOSE_TOO_LONG));
  // #661: the motor floor is its own reason, not the over-cap string.
  TEST_ASSERT_EQUAL_STRING("dose_below_min_pulse", refusalReason(Refusal::DOSE_TOO_SHORT));
  TEST_ASSERT_EQUAL_STRING("hardware_variant_mismatch", refusalReason(Refusal::HARDWARE_VARIANT));
}

// ---------------------------------------------------------------- safe mode

void test_reset_history_counts_three_abnormal_resets_in_ten_minutes(void) {
  ResetHistory history;
  TEST_ASSERT_TRUE(history.addBoot(RESET_BROWNOUT, 1000, true, 600));
  TEST_ASSERT_TRUE(history.addBoot(RESET_TASK_WDT, 1120, true, 600));
  TEST_ASSERT_FALSE(history.safeModeRequired(3));
  TEST_ASSERT_TRUE(history.addBoot(RESET_BROWNOUT, 1180, true, 600));
  TEST_ASSERT_TRUE(history.safeModeRequired(3));
  TEST_ASSERT_EQUAL_UINT8(3, history.count());
  TEST_ASSERT_TRUE((history.mask() & (1UL << RESET_BROWNOUT)) != 0);
  TEST_ASSERT_TRUE((history.mask() & (1UL << RESET_TASK_WDT)) != 0);
}

void test_reset_history_does_not_count_brownouts_spread_over_an_hour(void) {
  ResetHistory history;
  history.addBoot(RESET_BROWNOUT, 1000, true, 600);
  history.addBoot(RESET_BROWNOUT, 2000, true, 600);  // same window (1000 s? no: >600)
  // The second reset is 1000 s after the first: it starts a new window.
  TEST_ASSERT_EQUAL_UINT8(1, history.count());
  history.addBoot(RESET_BROWNOUT, 2500, true, 600);
  history.addBoot(RESET_BROWNOUT, 3000, true, 600);
  TEST_ASSERT_TRUE(history.safeModeRequired(3));
}

void test_reset_history_poweron_clears_and_normal_resets_do_not_count(void) {
  ResetHistory history;
  history.addBoot(RESET_BROWNOUT, 1000, true, 600);
  history.addBoot(RESET_BROWNOUT, 1100, true, 600);
  history.addBoot(RESET_SOFTWARE, 1200, true, 600);  // deliberate restart
  TEST_ASSERT_EQUAL_UINT8(2, history.count());
  history.addBoot(RESET_POWERON, 1300, true, 600);
  TEST_ASSERT_EQUAL_UINT8(0, history.count());
  TEST_ASSERT_EQUAL_UINT32(0, history.mask());
}

void test_reset_history_without_a_clock_counts_consecutive_resets(void) {
  ResetHistory history;
  history.addBoot(RESET_PANIC, 0, false, 600);
  history.addBoot(RESET_TASK_WDT, 0, false, 600);
  TEST_ASSERT_FALSE(history.safeModeRequired(3));
  history.addBoot(RESET_BROWNOUT, 0, false, 600);
  TEST_ASSERT_TRUE(history.safeModeRequired(3));
}

void test_safe_mode_window_is_thirty_minutes(void) {
  SafeModeWindow window;
  window.begin(true, 1700000000UL, 5000, 30UL * 60UL * 1000UL);
  TEST_ASSERT_TRUE(window.clockAnchored());
  TEST_ASSERT_EQUAL_UINT32(1700000000UL + 1800UL, window.untilEpoch());
  TEST_ASSERT_FALSE(window.elapsed(true, 1700001700UL, 100000));
  TEST_ASSERT_TRUE(window.elapsed(true, 1700001800UL, 100000));
}

void test_safe_mode_window_falls_back_to_uptime_without_a_clock(void) {
  SafeModeWindow window;
  window.begin(false, 0, 10000, 30UL * 60UL * 1000UL);
  TEST_ASSERT_FALSE(window.clockAnchored());
  TEST_ASSERT_FALSE(window.elapsed(false, 0, 10000 + 1799999UL));
  TEST_ASSERT_TRUE(window.elapsed(false, 0, 10000 + 1800000UL));
}

void test_safe_mode_window_resumes_from_nvs(void) {
  SafeModeWindow window;
  window.resume(1700001800UL, 100, 30UL * 60UL * 1000UL);
  TEST_ASSERT_FALSE(window.elapsed(true, 1700001000UL, 100));
  TEST_ASSERT_TRUE(window.elapsed(true, 1700001800UL, 100));
}

void test_describe_reset_reasons(void) {
  char out[64];
  describeResetReasons((1UL << RESET_BROWNOUT) | (1UL << RESET_TASK_WDT), out, sizeof(out));
  TEST_ASSERT_EQUAL_STRING("task_wdt,brownout", out);
  describeResetReasons(0, out, sizeof(out));
  TEST_ASSERT_EQUAL_STRING("none", out);
}

// ---------------------------------------------------------------- safety trip

void test_safety_trip_starts_pending(void) {
  SafetyTrip trip;
  trip.start(0x1a2b3c4dUL);
  TEST_ASSERT_TRUE(trip.pending());
  TEST_ASSERT_EQUAL_UINT32(0x1a2b3c4dUL, trip.id());
  TEST_ASSERT_FALSE(trip.reported());
}

void test_safety_trip_reports_once(void) {
  SafetyTrip trip;
  trip.start(7);
  trip.markReported();
  TEST_ASSERT_FALSE(trip.pending());
  TEST_ASSERT_TRUE(trip.reported());
  // A resume with reported=true (a reboot after delivery) stays silent.
  trip.resume(7, true);
  TEST_ASSERT_FALSE(trip.pending());
}

void test_safety_trip_resume_after_reboot(void) {
  SafetyTrip trip;
  trip.resume(0x0badf00dUL, false);
  TEST_ASSERT_TRUE(trip.pending());
  TEST_ASSERT_EQUAL_UINT32(0x0badf00dUL, trip.id());
  trip.resume(0x0badf00dUL, true);
  TEST_ASSERT_FALSE(trip.pending());
}

void test_safety_trip_new_id_never_zero(void) {
  TEST_ASSERT_EQUAL_UINT32(1UL, SafetyTrip::newId(0));
  TEST_ASSERT_EQUAL_UINT32(0x1a2b3c4dUL, SafetyTrip::newId(0x1a2b3c4dUL));
}

void test_safety_trip_event_id_is_stable_and_valid(void) {
  char out[24];
  SafetyTrip::eventId(0x1a2b3c4dUL, out, sizeof(out));
  TEST_ASSERT_EQUAL_STRING("trip-1a2b3c4d", out);
  // The ingest contract requires event_id min 8; this is always 13.
  TEST_ASSERT_EQUAL_UINT(13, strlen(out));
}

void test_safety_trip_clear(void) {
  SafetyTrip trip;
  trip.start(9);
  trip.markReported();
  trip.clear();
  TEST_ASSERT_FALSE(trip.pending());
  TEST_ASSERT_EQUAL_UINT32(0UL, trip.id());
}

// ---------------------------------------------------------------- button guard

void test_button_noise_disables_after_more_than_five_glitches_in_a_minute(void) {
  ButtonNoiseGuard guard;
  guard.configure(60000UL, 5, 600000UL);

  for (int i = 0; i < 5; i++) {
    guard.recordGlitch(1000 + (unsigned long)i * 1000);
    TEST_ASSERT_FALSE(guard.disabled(1000 + (unsigned long)i * 1000));
  }
  guard.recordGlitch(7000);
  TEST_ASSERT_TRUE(guard.justDisabled());
  TEST_ASSERT_TRUE(guard.disabled(7001));

  // Still disabled at 9 minutes 59 s, back at 10 minutes.
  TEST_ASSERT_TRUE(guard.disabled(7000 + 599999UL));
  TEST_ASSERT_FALSE(guard.disabled(7000 + 600000UL));
  TEST_ASSERT_FALSE(guard.justDisabled());
}

void test_button_noise_window_forgets_old_glitches(void) {
  ButtonNoiseGuard guard;
  guard.configure(60000UL, 5, 600000UL);
  for (int i = 0; i < 4; i++) guard.recordGlitch(1000 + (unsigned long)i * 1000);
  // More than a minute later the window restarts: the 5th is the first of a
  // new window, so the button stays enabled.
  guard.recordGlitch(100000);
  guard.recordGlitch(100001);
  TEST_ASSERT_FALSE(guard.disabled(100002));
}

// ---------------------------------------------------------------- rate limits

void test_token_bucket_refills_and_caps(void) {
  TokenBucket bucket;
  bucket.configure(2, 1000UL);
  TEST_ASSERT_TRUE(bucket.tryConsume(100));
  TEST_ASSERT_TRUE(bucket.tryConsume(100));
  TEST_ASSERT_FALSE(bucket.tryConsume(100));
  TEST_ASSERT_TRUE(bucket.tryConsume(1100));
  TEST_ASSERT_FALSE(bucket.tryConsume(1100));
  // Ten seconds later only two tokens are available, not ten.
  TEST_ASSERT_TRUE(bucket.tryConsume(11100));
  TEST_ASSERT_TRUE(bucket.tryConsume(11100));
  TEST_ASSERT_FALSE(bucket.tryConsume(11100));
}

void test_net_retry_backs_off_exponentially_and_caps(void) {
  NetRetry retry;
  retry.configure(5000UL, 300000UL);
  TEST_ASSERT_TRUE(retry.ready(0));

  retry.recordFailure(1000, 0);
  TEST_ASSERT_FALSE(retry.ready(1000 + 4999));
  TEST_ASSERT_TRUE(retry.ready(1000 + 5000));

  retry.recordFailure(1000, 0);  // failures = 2 -> 10 s
  TEST_ASSERT_FALSE(retry.ready(1000 + 9999));
  TEST_ASSERT_TRUE(retry.ready(1000 + 10000));

  for (int i = 0; i < 10; i++) retry.recordFailure(1000, 0);
  TEST_ASSERT_FALSE(retry.ready(1000 + 299999));
  TEST_ASSERT_TRUE(retry.ready(1000 + 300000));

  retry.recordSuccess();
  TEST_ASSERT_TRUE(retry.ready(0));
  TEST_ASSERT_EQUAL_UINT8(0, retry.failures());
}

void test_net_retry_jitter_stays_inside_twenty_percent(void) {
  NetRetry retry;
  retry.configure(10000UL, 300000UL);
  retry.recordFailure(0, -20);   // 10 s base, minus 20 % -> 8 s
  TEST_ASSERT_FALSE(retry.ready(7999));
  TEST_ASSERT_TRUE(retry.ready(8000));

  retry.recordFailure(0, 20);    // second failure: 20 s base, plus 20 % -> 24 s
  TEST_ASSERT_FALSE(retry.ready(23999));
  TEST_ASSERT_TRUE(retry.ready(24000));
}

// ---------------------------------------------------------------- farm-local time

void test_farm_local_minute_of_day_handles_positive_and_negative_offsets(void) {
  // 22:00 UTC + 480 min = 06:00 the next farm-local day (the #409 symptom).
  TEST_ASSERT_EQUAL_INT(360, farmLocalMinuteOfDay(22 * 60, 480));
  // 00:00 UTC - 60 min = 23:00 on the previous farm-local day.
  TEST_ASSERT_EQUAL_INT(1380, farmLocalMinuteOfDay(0, -60));
  // 23:00 UTC + 120 min = 01:00 the next farm-local day.
  TEST_ASSERT_EQUAL_INT(60, farmLocalMinuteOfDay(23 * 60, 120));
  TEST_ASSERT_EQUAL_INT(0, farmLocalMinuteOfDay(0, 0));
  TEST_ASSERT_EQUAL_INT(0, farmLocalMinuteOfDay(0, 1440));
  TEST_ASSERT_EQUAL_INT(0, farmLocalMinuteOfDay(0, -1440));
}

void test_farm_local_date_rolls_forward_over_month_and_year(void) {
  const FarmLocalTime local = farmLocalTime(2026, 10, 31, 22 * 60, 480);
  TEST_ASSERT_EQUAL_INT(2026, local.year);
  TEST_ASSERT_EQUAL_INT(11, local.month);
  TEST_ASSERT_EQUAL_INT(1, local.day);
  TEST_ASSERT_EQUAL_INT(360, local.minuteOfDay);
  TEST_ASSERT_EQUAL_UINT32(20261101UL, farmDateKey(local));
}

void test_farm_local_date_rolls_back_and_handles_leap_day(void) {
  // 01:00 UTC - 120 min = 23:00 on 2025-12-31.
  const FarmLocalTime back = farmLocalTime(2026, 1, 1, 1 * 60, -120);
  TEST_ASSERT_EQUAL_INT(2025, back.year);
  TEST_ASSERT_EQUAL_INT(12, back.month);
  TEST_ASSERT_EQUAL_INT(31, back.day);
  TEST_ASSERT_EQUAL_INT(23 * 60, back.minuteOfDay);

  // A leap year keeps 29 February.
  const FarmLocalTime leap = farmLocalTime(2028, 2, 28, 23 * 60, 60);
  TEST_ASSERT_EQUAL_INT(2028, leap.year);
  TEST_ASSERT_EQUAL_INT(2, leap.month);
  TEST_ASSERT_EQUAL_INT(29, leap.day);
  TEST_ASSERT_EQUAL_INT(0, leap.minuteOfDay);

  // A non-leap year goes straight to 1 March.
  const FarmLocalTime plain = farmLocalTime(2027, 2, 28, 23 * 60, 60);
  TEST_ASSERT_EQUAL_INT(2027, plain.year);
  TEST_ASSERT_EQUAL_INT(3, plain.month);
  TEST_ASSERT_EQUAL_INT(1, plain.day);
}

// ---------------------------------------------------------------- status (1.8.0)

void test_fault_debounce_needs_consecutive_failures(void) {
  FaultDebounce d;
  d.configure(3);
  TEST_ASSERT_FALSE(d.update(false));
  TEST_ASSERT_FALSE(d.update(false));
  TEST_ASSERT_FALSE(d.update(true));   // one good check resets the run
  TEST_ASSERT_FALSE(d.update(false));
  TEST_ASSERT_FALSE(d.update(false));
  TEST_ASSERT_TRUE(d.update(false));
  TEST_ASSERT_TRUE(d.update(false));
  TEST_ASSERT_FALSE(d.update(true));   // recovers on the first pass
}

void test_fault_latches_until_cause_gone_and_acknowledged(void) {
  FaultManager f;
  TEST_ASSERT_FALSE(f.indicatorOn());
  TEST_ASSERT_TRUE(f.report(Fault::RTC, true, 1000, 10));
  TEST_ASSERT_FALSE(f.report(Fault::RTC, true, 1001, 20));   // already latched
  TEST_ASSERT_TRUE(f.indicatorOn());

  // Acknowledging while the cause is present clears nothing.
  TEST_ASSERT_EQUAL_UINT8(0, f.acknowledge());
  TEST_ASSERT_TRUE(f.indicatorOn());

  // Cause gone: still latched until the operator acknowledges.
  f.report(Fault::RTC, false, 1002, 30);
  TEST_ASSERT_TRUE(f.indicatorOn());
  TEST_ASSERT_EQUAL_UINT8(faultBit(Fault::RTC), f.acknowledge());
  TEST_ASSERT_FALSE(f.indicatorOn());
  TEST_ASSERT_EQUAL_UINT16(1, f.count(Fault::RTC));
  TEST_ASSERT_EQUAL_UINT32(1000, f.lastEpoch());
}

void test_fault_acknowledge_keeps_faults_still_present(void) {
  FaultManager f;
  f.report(Fault::HOPPER_SENSOR, true, 0, 1);
  f.raiseEvent(Fault::RELAY_OVERRUN, 0, 2);
  TEST_ASSERT_TRUE(f.latched(Fault::RELAY_OVERRUN));
  TEST_ASSERT_FALSE(f.present(Fault::RELAY_OVERRUN));
  TEST_ASSERT_EQUAL_UINT8(faultBit(Fault::RELAY_OVERRUN), f.acknowledge());
  TEST_ASSERT_TRUE(f.latched(Fault::HOPPER_SENSOR));
  TEST_ASSERT_TRUE(f.indicatorOn());
  TEST_ASSERT_EQUAL(Fault::RELAY_OVERRUN, f.lastFault());
}

void test_fault_counts_each_new_occurrence(void) {
  FaultManager f;
  f.raiseEvent(Fault::RELAY_OVERRUN, 0, 1);
  f.raiseEvent(Fault::RELAY_OVERRUN, 0, 2);   // re-trips while latched
  TEST_ASSERT_EQUAL_UINT16(2, f.count(Fault::RELAY_OVERRUN));
  TEST_ASSERT_FALSE(f.report(Fault::NONE, true, 0, 3));
  TEST_ASSERT_EQUAL_STRING("hopper_sensor", faultName(Fault::HOPPER_SENSOR));
  TEST_ASSERT_EQUAL_STRING("safe_mode", faultName(Fault::SAFE_MODE));
}

// A missing DS18B20 probe is bit 5 of the fault masks. The bit must stay clear
// of the pre-existing faults: the server's name map and the heartbeat `diag`
// masks are indexed by this value.
void test_temp_sensor_is_fault_bit_five(void) {
  TEST_ASSERT_EQUAL_UINT8(32, faultBit(Fault::TEMP_SENSOR));
  TEST_ASSERT_EQUAL_UINT8(1 << 5, faultBit(Fault::TEMP_SENSOR));
  TEST_ASSERT_EQUAL_STRING("temp_sensor", faultName(Fault::TEMP_SENSOR));
  // Still below COUNT, so FaultManager can store and report it.
  TEST_ASSERT_TRUE((uint8_t)Fault::TEMP_SENSOR < (uint8_t)Fault::COUNT);

  FaultManager f;
  TEST_ASSERT_TRUE(f.report(Fault::TEMP_SENSOR, true, 1000, 10));
  TEST_ASSERT_TRUE(f.present(Fault::TEMP_SENSOR));
  TEST_ASSERT_EQUAL_UINT8(32, f.presentMask());
}

// Expected-sensor policy: a missing sensor is a fault only while it is expected.
// An intentionally unplugged one reports false, which clears the *present* bit
// while the latched bit waits for the operator's acknowledgement.
void test_sensor_fault_expected_policy(void) {
  TEST_ASSERT_TRUE(sensorFaultExpected(true, false));    // expected, missing
  TEST_ASSERT_FALSE(sensorFaultExpected(true, true));    // expected, present
  TEST_ASSERT_FALSE(sensorFaultExpected(false, false));  // unplugged, missing
  TEST_ASSERT_FALSE(sensorFaultExpected(false, true));   // unplugged, present

  FaultManager f;
  f.report(Fault::TEMP_SENSOR, sensorFaultExpected(true, false), 1000, 10);
  TEST_ASSERT_TRUE(f.present(Fault::TEMP_SENSOR));
  TEST_ASSERT_TRUE(f.latched(Fault::TEMP_SENSOR));

  // The operator marks it unplugged: the present bit clears, the latch stays.
  f.report(Fault::TEMP_SENSOR, sensorFaultExpected(false, false), 1001, 20);
  TEST_ASSERT_FALSE(f.present(Fault::TEMP_SENSOR));
  TEST_ASSERT_TRUE(f.latched(Fault::TEMP_SENSOR));
  TEST_ASSERT_TRUE(f.indicatorOn());
  TEST_ASSERT_EQUAL_UINT8(faultBit(Fault::TEMP_SENSOR), f.acknowledge());
  TEST_ASSERT_FALSE(f.indicatorOn());

  // Re-enabling the expectation raises it again (a new occurrence).
  TEST_ASSERT_TRUE(f.report(Fault::TEMP_SENSOR, sensorFaultExpected(true, false), 1002, 30));
  TEST_ASSERT_EQUAL_UINT16(2, f.count(Fault::TEMP_SENSOR));
}

void test_indicators_follow_the_status_rules(void) {
  IndicatorInputs in = { false, false, false, false };
  IndicatorLevels out = indicatorLevels(in, 0, 1000);
  TEST_ASSERT_TRUE(out.power);
  TEST_ASSERT_FALSE(out.feeding);
  TEST_ASSERT_FALSE(out.wifi);   // disconnected: blue off, not a fault
  TEST_ASSERT_FALSE(out.fault);

  in.feeding = true;
  in.wifiConnected = true;
  in.fault = true;
  out = indicatorLevels(in, 0, 1000);
  TEST_ASSERT_TRUE(out.feeding);
  TEST_ASSERT_TRUE(out.wifi);    // solid only once joined
  TEST_ASSERT_TRUE(out.fault);
}

void test_wifi_indicator_blinks_while_provisioning(void) {
  IndicatorInputs in = { false, true, true, false };   // join test connected
  TEST_ASSERT_TRUE(indicatorLevels(in, 0, 1000).wifi);
  TEST_ASSERT_TRUE(indicatorLevels(in, 499, 1000).wifi);
  TEST_ASSERT_FALSE(indicatorLevels(in, 500, 1000).wifi);
  TEST_ASSERT_FALSE(indicatorLevels(in, 999, 1000).wifi);
  TEST_ASSERT_TRUE(indicatorLevels(in, 1000, 1000).wifi);
}

int main(int, char **) {
  UNITY_BEGIN();

  RUN_TEST(test_median_rejects_empty_and_sorts);
  RUN_TEST(test_temperature_rejects_library_sentinels);
  RUN_TEST(test_hopper_first_valid_cycle_reports_its_percentage);
  RUN_TEST(test_hopper_rejects_a_cycle_of_spikes_and_keeps_the_last_reading);
  RUN_TEST(test_hopper_ignores_a_few_samples_of_which_most_are_implausible);
  RUN_TEST(test_hopper_persistence_needs_three_cycles_for_a_big_jump);
  RUN_TEST(test_hopper_alternating_flap_never_changes_state);
  RUN_TEST(test_hopper_hysteresis_holds_low_inside_the_band);
  RUN_TEST(test_hopper_state_change_waits_for_the_hold_time);
  RUN_TEST(test_hopper_never_reports_a_zero_for_an_invalid_first_cycle);

  RUN_TEST(test_dispense_gate_gap_between_any_two_dispenses);
  RUN_TEST(test_dispense_gate_hourly_ceiling);
  RUN_TEST(test_dispense_gate_daily_cap_and_absolute_limits);
  RUN_TEST(test_dispense_gate_zero_daily_and_hourly_are_unlimited);
  RUN_TEST(test_dispense_gate_zero_gap_relay_pulse_are_unlimited);
  RUN_TEST(test_dispense_gate_hourly_ceiling_up_to_sixty);
  RUN_TEST(test_dispense_gate_calibration_exception);
  RUN_TEST(test_refusal_reasons_match_the_server_contract);

  RUN_TEST(test_reset_history_counts_three_abnormal_resets_in_ten_minutes);
  RUN_TEST(test_reset_history_does_not_count_brownouts_spread_over_an_hour);
  RUN_TEST(test_reset_history_poweron_clears_and_normal_resets_do_not_count);
  RUN_TEST(test_reset_history_without_a_clock_counts_consecutive_resets);
  RUN_TEST(test_safe_mode_window_is_thirty_minutes);
  RUN_TEST(test_safe_mode_window_falls_back_to_uptime_without_a_clock);
  RUN_TEST(test_safe_mode_window_resumes_from_nvs);
  RUN_TEST(test_safety_trip_starts_pending);
  RUN_TEST(test_safety_trip_reports_once);
  RUN_TEST(test_safety_trip_resume_after_reboot);
  RUN_TEST(test_safety_trip_new_id_never_zero);
  RUN_TEST(test_safety_trip_event_id_is_stable_and_valid);
  RUN_TEST(test_safety_trip_clear);
  RUN_TEST(test_describe_reset_reasons);

  RUN_TEST(test_button_noise_disables_after_more_than_five_glitches_in_a_minute);
  RUN_TEST(test_button_noise_window_forgets_old_glitches);

  RUN_TEST(test_token_bucket_refills_and_caps);
  RUN_TEST(test_net_retry_backs_off_exponentially_and_caps);
  RUN_TEST(test_net_retry_jitter_stays_inside_twenty_percent);

  RUN_TEST(test_farm_local_minute_of_day_handles_positive_and_negative_offsets);
  RUN_TEST(test_farm_local_date_rolls_forward_over_month_and_year);
  RUN_TEST(test_farm_local_date_rolls_back_and_handles_leap_day);
  RUN_TEST(test_fault_debounce_needs_consecutive_failures);
  RUN_TEST(test_fault_latches_until_cause_gone_and_acknowledged);
  RUN_TEST(test_fault_acknowledge_keeps_faults_still_present);
  RUN_TEST(test_fault_counts_each_new_occurrence);
  RUN_TEST(test_temp_sensor_is_fault_bit_five);
  RUN_TEST(test_sensor_fault_expected_policy);
  RUN_TEST(test_indicators_follow_the_status_rules);
  RUN_TEST(test_wifi_indicator_blinks_while_provisioning);

  return UNITY_END();
}
