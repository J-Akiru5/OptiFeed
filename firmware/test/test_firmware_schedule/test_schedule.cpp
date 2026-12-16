/*
  Native tests for the configurable feeding schedule schema v2 (schedule.h).
  Runs with `pio test -d firmware -e native`.
*/
#include <unity.h>

#include <ArduinoJson.h>
#include <stdio.h>
#include <string.h>

#include "../../firmware-main/config.h"
#include "../../firmware-main/schedule.h"
#include "../../firmware-main/safety.h"

using namespace fw;

void setUp(void) {}
void tearDown(void) {}

static const char *kChecksum =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

static const char *kValidResponse =
    "{\"paused\":false,\"requires_v2\":true,\"schema_version\":2,"
    "\"config_rev\":7,\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
    "\"config\":{\"version\":2,\"rev\":7,\"schema_version\":2,\"paused\":false,"
    "\"schedules\":["
    "{\"id\":\"sched-a\",\"name\":\"Morning mix\",\"enabled\":true,"
    "\"allocationMode\":\"custom\",\"feedingRatePct\":2,\"daysOfWeek\":31,"
    "\"feedProfileId\":\"profile-a\",\"calibrationRunId\":\"cal-1\","
    "\"gramsPerSecond\":4,\"dailyFeedG\":300,"
    "\"allocations\":[{\"timeLocal\":\"06:00\",\"grams\":100,\"durationMs\":25000},"
    "{\"timeLocal\":\"12:00\",\"grams\":200,\"durationMs\":50000}]},"
    "{\"id\":\"sched-b\",\"name\":\"Evening\",\"enabled\":true,"
    "\"allocationMode\":\"equal\",\"feedingRatePct\":1.5,\"daysOfWeek\":127,"
    "\"feedProfileId\":\"profile-b\",\"calibrationRunId\":null,"
    "\"gramsPerSecond\":2.5,\"dailyFeedG\":125,"
    "\"allocations\":[{\"timeLocal\":\"18:00\",\"grams\":125,\"durationMs\":50000}]}"
    "]}}";

static const char *kPausedResponse =
    "{\"paused\":true,\"requires_v2\":true,\"schema_version\":2,"
    "\"config_rev\":8,\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
    "\"config\":{\"version\":2,\"rev\":8,\"schema_version\":2,\"paused\":true,\"schedules\":[]}}";

// Values above the old 5,000 g / 300,000 ms schedule bounds, within the
// widened config.h contract (daily <= 50,000 g, relay <= 3,600,000 ms).
static const char *kWidenedScheduleResponse =
    "{\"paused\":false,\"requires_v2\":true,\"schema_version\":2,"
    "\"config_rev\":9,\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
    "\"config\":{\"version\":2,\"rev\":9,\"schema_version\":2,\"paused\":false,"
    "\"schedules\":[{\"id\":\"sched-wide\",\"name\":\"Wide\",\"enabled\":true,"
    "\"allocationMode\":\"custom\",\"feedingRatePct\":2,\"daysOfWeek\":127,"
    "\"feedProfileId\":\"profile-wide\",\"calibrationRunId\":null,"
    "\"gramsPerSecond\":4,\"dailyFeedG\":6000,"
    "\"allocations\":[{\"timeLocal\":\"06:00\",\"grams\":6000,\"durationMs\":1500000}]}]}}";

static ScheduleParseStatus parseResponse(const char *json, ScheduleConfig &out,
                                         const char *&rejected) {
  JsonDocument doc;
  const DeserializationError error = deserializeJson(doc, json);
  if (error) {
    rejected = "json";
    return ScheduleParseStatus::MALFORMED;
  }
  rejected = nullptr;
  return readScheduleResponse(doc, out, &rejected);
}

static ScheduleParseStatus parseSingleAllocation(float rateGps, float dailyFeedG, float grams,
                                                 uint32_t durationMs, ScheduleConfig &out,
                                                 const char *&rejected) {
  JsonDocument doc;
  doc["paused"] = false;
  doc["requires_v2"] = true;
  doc["schema_version"] = 2;
  doc["config_rev"] = 12;
  doc["config_checksum"] = kChecksum;
  JsonObject cfg = doc["config"].to<JsonObject>();
  cfg["version"] = 2;
  cfg["rev"] = 12;
  cfg["schema_version"] = 2;
  cfg["paused"] = false;
  JsonObject schedule = cfg["schedules"].to<JsonArray>().add<JsonObject>();
  schedule["id"] = "sched-x";
  schedule["enabled"] = true;
  schedule["allocationMode"] = "custom";
  schedule["feedingRatePct"] = 1;
  schedule["daysOfWeek"] = 127;
  schedule["feedProfileId"] = "profile-x";
  schedule["gramsPerSecond"] = rateGps;
  schedule["dailyFeedG"] = dailyFeedG;
  JsonObject allocation = schedule["allocations"].to<JsonArray>().add<JsonObject>();
  allocation["timeLocal"] = "06:00";
  allocation["grams"] = grams;
  allocation["durationMs"] = durationMs;
  rejected = nullptr;
  return readScheduleResponse(doc, out, &rejected);
}

void test_valid_multi_schedule_payload_parses() {
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;
  const ScheduleParseStatus status = parseResponse(kValidResponse, config, rejected);
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OK, (int)status);
  TEST_ASSERT_NULL(rejected);
  TEST_ASSERT_TRUE(config.active);
  TEST_ASSERT_FALSE(config.paused);
  TEST_ASSERT_EQUAL_UINT32(7UL, config.rev);
  TEST_ASSERT_EQUAL_STRING(kChecksum, config.checksum);
  TEST_ASSERT_EQUAL_UINT8(2, config.scheduleCount);
  TEST_ASSERT_EQUAL_UINT8(3, config.totalAllocations);

  const DeviceSchedule &first = config.schedules[0];
  TEST_ASSERT_EQUAL_STRING("sched-a", first.id);
  TEST_ASSERT_EQUAL_STRING("profile-a", first.feedProfileId);
  TEST_ASSERT_EQUAL_STRING("cal-1", first.calibrationRunId);
  TEST_ASSERT_EQUAL_UINT8(31, first.daysOfWeek);
  TEST_ASSERT_EQUAL_FLOAT(4.0f, first.gramsPerSecond);
  TEST_ASSERT_EQUAL_FLOAT(300.0f, first.dailyFeedG);
  TEST_ASSERT_EQUAL_UINT8(0, first.allocationStartIndex);
  TEST_ASSERT_EQUAL_UINT8(2, first.allocationCount);
  TEST_ASSERT_EQUAL_UINT8(6, first.allocations[0].hour);
  TEST_ASSERT_EQUAL_UINT8(12, first.allocations[1].hour);
  TEST_ASSERT_EQUAL_FLOAT(200.0f, first.allocations[1].grams);
  TEST_ASSERT_EQUAL_UINT32(50000UL, first.allocations[1].durationMs);

  const DeviceSchedule &second = config.schedules[1];
  TEST_ASSERT_EQUAL_STRING("sched-b", second.id);
  TEST_ASSERT_EQUAL_STRING("", second.calibrationRunId);
  TEST_ASSERT_EQUAL_UINT8(2, second.allocationStartIndex);
  TEST_ASSERT_EQUAL_FLOAT(125.0f, second.dailyFeedG);
}

void test_paused_payload_is_valid_and_has_no_schedules() {
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;
  const ScheduleParseStatus status = parseResponse(kPausedResponse, config, rejected);
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OK, (int)status);
  TEST_ASSERT_TRUE(config.paused);
  TEST_ASSERT_EQUAL_UINT8(0, config.scheduleCount);
  TEST_ASSERT_EQUAL_UINT8(0, config.totalAllocations);
}

void test_paused_payload_with_schedules_is_rejected() {
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;
  const char *json =
      "{\"paused\":true,\"requires_v2\":true,\"schema_version\":2,"
      "\"config_rev\":8,\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":8,\"schema_version\":2,\"paused\":true,"
      "\"schedules\":[{\"id\":\"s\",\"enabled\":true,\"allocationMode\":\"equal\","
      "\"feedingRatePct\":1,\"daysOfWeek\":127,\"feedProfileId\":\"p\","
      "\"gramsPerSecond\":4,\"dailyFeedG\":10,"
      "\"allocations\":[{\"timeLocal\":\"06:00\",\"grams\":10,\"durationMs\":2500}]}]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)parseResponse(json, config, rejected));
  TEST_ASSERT_EQUAL_STRING("schedules", rejected);
}

void test_response_envelope_must_match_payload() {
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;

  // Unknown contract version.
  const char *unsupported =
      "{\"requires_v2\":true,\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":3,\"rev\":1,\"schema_version\":2,\"paused\":true,\"schedules\":[]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::UNSUPPORTED,
                        (int)parseResponse(unsupported, config, rejected));

  // Missing requires_v2.
  const char *noFlag =
      "{\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":true,\"schedules\":[]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::MALFORMED,
                        (int)parseResponse(noFlag, config, rejected));
  TEST_ASSERT_EQUAL_STRING("requires_v2", rejected);

  // Missing config object is the legacy contract, not an error.
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::MISSING,
                        (int)parseResponse("{\"schedule_changed\":false}", config, rejected));

  // Top-level rev differs from payload rev.
  const char *revMismatch =
      "{\"requires_v2\":true,\"schema_version\":2,\"config_rev\":2,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":true,\"schedules\":[]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)parseResponse(revMismatch, config, rejected));
  TEST_ASSERT_EQUAL_STRING("rev", rejected);

  // Bad checksum shape.
  const char *badChecksum =
      "{\"requires_v2\":true,\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"not-a-checksum\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":true,\"schedules\":[]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::MALFORMED,
                        (int)parseResponse(badChecksum, config, rejected));
  TEST_ASSERT_EQUAL_STRING("config_checksum", rejected);

  // Top-level paused disagrees with payload paused.
  const char *pausedMismatch =
      "{\"paused\":false,\"requires_v2\":true,\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":true,\"schedules\":[]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)parseResponse(pausedMismatch, config, rejected));
  TEST_ASSERT_EQUAL_STRING("paused", rejected);
}

void test_invalid_schedule_fields_are_rejected_without_partial_apply() {
  ScheduleConfig config = pausedScheduleConfig();
  const char *rejected = nullptr;

  const char *badTime =
      "{\"paused\":false,\"requires_v2\":true,\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":false,"
      "\"schedules\":[{\"id\":\"s1\",\"enabled\":true,\"allocationMode\":\"equal\","
      "\"feedingRatePct\":1,\"daysOfWeek\":127,\"feedProfileId\":\"p\","
      "\"gramsPerSecond\":4,\"dailyFeedG\":10,"
      "\"allocations\":[{\"timeLocal\":\"25:00\",\"grams\":10,\"durationMs\":2500}]}]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::MALFORMED,
                        (int)parseResponse(badTime, config, rejected));
  TEST_ASSERT_EQUAL_STRING("timeLocal", rejected);
  // The previously active (paused) configuration is untouched.
  TEST_ASSERT_TRUE(config.paused);
  TEST_ASSERT_TRUE(config.active);

  const char *overDay =
      "{\"paused\":false,\"requires_v2\":true,\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":false,"
      "\"schedules\":[{\"id\":\"s1\",\"enabled\":true,\"allocationMode\":\"custom\","
      "\"feedingRatePct\":1,\"daysOfWeek\":127,\"feedProfileId\":\"p\","
      "\"gramsPerSecond\":4,\"dailyFeedG\":50001,"
      "\"allocations\":[{\"timeLocal\":\"06:00\",\"grams\":10,\"durationMs\":2500}]}]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)parseResponse(overDay, config, rejected));
  TEST_ASSERT_EQUAL_STRING("dailyFeedG", rejected);

  const char *duplicateTimes =
      "{\"paused\":false,\"requires_v2\":true,\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":false,"
      "\"schedules\":[{\"id\":\"s1\",\"enabled\":true,\"allocationMode\":\"equal\","
      "\"feedingRatePct\":1,\"daysOfWeek\":127,\"feedProfileId\":\"p\","
      "\"gramsPerSecond\":4,\"dailyFeedG\":20,"
      "\"allocations\":[{\"timeLocal\":\"06:00\",\"grams\":10,\"durationMs\":2500},"
      "{\"timeLocal\":\"06:00\",\"grams\":10,\"durationMs\":2500}]}]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)parseResponse(duplicateTimes, config, rejected));
  TEST_ASSERT_EQUAL_STRING("timeLocal", rejected);

  const char *tooLongDuration =
      "{\"paused\":false,\"requires_v2\":true,\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":false,"
      "\"schedules\":[{\"id\":\"s1\",\"enabled\":true,\"allocationMode\":\"equal\","
      "\"feedingRatePct\":1,\"daysOfWeek\":127,\"feedProfileId\":\"p\","
      "\"gramsPerSecond\":0.5,\"dailyFeedG\":50000,"
      "\"allocations\":[{\"timeLocal\":\"06:00\",\"grams\":50000,\"durationMs\":100000001}]}]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)parseResponse(tooLongDuration, config, rejected));
  TEST_ASSERT_EQUAL_STRING("durationMs", rejected);

  const char *badRate =
      "{\"paused\":false,\"requires_v2\":true,\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":false,"
      "\"schedules\":[{\"id\":\"s1\",\"enabled\":true,\"allocationMode\":\"equal\","
      "\"feedingRatePct\":1,\"daysOfWeek\":127,\"feedProfileId\":\"p\","
      "\"gramsPerSecond\":60,\"dailyFeedG\":10,"
      "\"allocations\":[{\"timeLocal\":\"06:00\",\"grams\":10,\"durationMs\":2500}]}]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)parseResponse(badRate, config, rejected));
  TEST_ASSERT_EQUAL_STRING("gramsPerSecond", rejected);

  const char *badDays =
      "{\"paused\":false,\"requires_v2\":true,\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":false,"
      "\"schedules\":[{\"id\":\"s1\",\"enabled\":true,\"allocationMode\":\"equal\","
      "\"feedingRatePct\":1,\"daysOfWeek\":0,\"feedProfileId\":\"p\","
      "\"gramsPerSecond\":4,\"dailyFeedG\":10,"
      "\"allocations\":[{\"timeLocal\":\"06:00\",\"grams\":10,\"durationMs\":2500}]}]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)parseResponse(badDays, config, rejected));
  TEST_ASSERT_EQUAL_STRING("daysOfWeek", rejected);

  const char *mismatchedDuration =
      "{\"paused\":false,\"requires_v2\":true,\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":false,"
      "\"schedules\":[{\"id\":\"s1\",\"enabled\":true,\"allocationMode\":\"equal\","
      "\"feedingRatePct\":1,\"daysOfWeek\":127,\"feedProfileId\":\"p\","
      "\"gramsPerSecond\":4,\"dailyFeedG\":10,"
      "\"allocations\":[{\"timeLocal\":\"06:00\",\"grams\":10,\"durationMs\":300000}]}]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)parseResponse(mismatchedDuration, config, rejected));
  TEST_ASSERT_EQUAL_STRING("durationMs", rejected);

  const char *mismatchedTotal =
      "{\"paused\":false,\"requires_v2\":true,\"schema_version\":2,\"config_rev\":1,"
      "\"config_checksum\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\","
      "\"config\":{\"version\":2,\"rev\":1,\"schema_version\":2,\"paused\":false,"
      "\"schedules\":[{\"id\":\"s1\",\"enabled\":true,\"allocationMode\":\"equal\","
      "\"feedingRatePct\":1,\"daysOfWeek\":127,\"feedProfileId\":\"p\","
      "\"gramsPerSecond\":4,\"dailyFeedG\":999,"
      "\"allocations\":[{\"timeLocal\":\"06:00\",\"grams\":10,\"durationMs\":2500}]}]}}";
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)parseResponse(mismatchedTotal, config, rejected));
  TEST_ASSERT_EQUAL_STRING("dailyFeedG", rejected);
}

void test_envelope_limits_reject_oversized_schedules() {
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;
  // Build a 9-schedule payload (one over kMaxSchedules).
  JsonDocument doc;
  doc["paused"] = false;
  doc["requires_v2"] = true;
  doc["schema_version"] = 2;
  doc["config_rev"] = 1;
  doc["config_checksum"] = kChecksum;
  JsonObject cfg = doc["config"].to<JsonObject>();
  cfg["version"] = 2;
  cfg["rev"] = 1;
  cfg["schema_version"] = 2;
  cfg["paused"] = false;
  JsonArray schedules = cfg["schedules"].to<JsonArray>();
  for (int i = 0; i < kMaxSchedules + 1; i++) {
    JsonObject s = schedules.add<JsonObject>();
    char id[16];
    snprintf(id, sizeof(id), "sched-%d", i);
    s["id"] = id;
    s["enabled"] = true;
    s["allocationMode"] = "equal";
    s["feedingRatePct"] = 1;
    s["daysOfWeek"] = 127;
    s["feedProfileId"] = "p";
    s["gramsPerSecond"] = 4;
    s["dailyFeedG"] = 10;
    JsonArray allocations = s["allocations"].to<JsonArray>();
    JsonObject a = allocations.add<JsonObject>();
    a["timeLocal"] = "06:00";
    a["grams"] = 10;
    a["durationMs"] = 2500;
  }
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)readScheduleResponse(doc, config, &rejected));
  TEST_ASSERT_EQUAL_STRING("schedules", rejected);
}

void test_widened_schedule_envelope_accepts_values_above_old_caps() {
  TEST_ASSERT_EQUAL_FLOAT(50000.0f, kScheduleHardMaxGramsPerDay);
  TEST_ASSERT_EQUAL_FLOAT(50000.0f, kScheduleHardMaxGramsPerDose);
  TEST_ASSERT_EQUAL_UINT32(100000000UL, kScheduleHardMaxDispenseMs);

  // 6,000 g per dose/day and a 1,500,000 ms relay were rejected before #1049.
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;
  const ScheduleParseStatus status = parseResponse(kWidenedScheduleResponse, config, rejected);
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OK, (int)status);
  TEST_ASSERT_NULL(rejected);
  TEST_ASSERT_EQUAL_UINT8(1, config.scheduleCount);
  const DeviceSchedule &schedule = config.schedules[0];
  TEST_ASSERT_EQUAL_STRING("sched-wide", schedule.id);
  TEST_ASSERT_EQUAL_FLOAT(6000.0f, schedule.dailyFeedG);
  TEST_ASSERT_EQUAL_FLOAT(6000.0f, schedule.allocations[0].grams);
  TEST_ASSERT_EQUAL_UINT32(1500000UL, schedule.allocations[0].durationMs);

  // Envelope boundaries themselves are accepted.
  ScheduleConfig boundary = emptyScheduleConfig();
  TEST_ASSERT_EQUAL_INT(
      (int)ScheduleParseStatus::OK,
      (int)parseSingleAllocation(50.0f, 50000.0f, 50000.0f, 1000000UL, boundary, rejected));
  TEST_ASSERT_EQUAL_FLOAT(50000.0f, boundary.schedules[0].allocations[0].grams);

  boundary = emptyScheduleConfig();
  TEST_ASSERT_EQUAL_INT(
      (int)ScheduleParseStatus::OK,
      (int)parseSingleAllocation(4.0f, 14400.0f, 14400.0f, 3600000UL, boundary, rejected));
  TEST_ASSERT_EQUAL_UINT32(3600000UL, boundary.schedules[0].allocations[0].durationMs);

  // 50,000 g at 0.5 g/s is the protocol ceiling (100,000,000 ms) and is accepted.
  boundary = emptyScheduleConfig();
  TEST_ASSERT_EQUAL_INT(
      (int)ScheduleParseStatus::OK,
      (int)parseSingleAllocation(0.5f, 50000.0f, 50000.0f, 100000000UL, boundary, rejected));
  TEST_ASSERT_EQUAL_UINT32(100000000UL, boundary.schedules[0].allocations[0].durationMs);
}

void test_widened_schedule_envelope_rejects_absurd_values() {
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;

  // Daily total above the 50,000 g sanity envelope.
  TEST_ASSERT_EQUAL_INT(
      (int)ScheduleParseStatus::OUT_OF_RANGE,
      (int)parseSingleAllocation(4.0f, 50001.0f, 10.0f, 2500UL, config, rejected));
  TEST_ASSERT_EQUAL_STRING("dailyFeedG", rejected);

  // Single allocation above the 50,000 g sanity envelope.
  TEST_ASSERT_EQUAL_INT(
      (int)ScheduleParseStatus::OUT_OF_RANGE,
      (int)parseSingleAllocation(50.0f, 50000.0f, 50001.0f, 1000020UL, config, rejected));
  TEST_ASSERT_EQUAL_STRING("grams", rejected);

  // Relay duration above the 100,000,000 ms protocol sanity envelope.
  TEST_ASSERT_EQUAL_INT(
      (int)ScheduleParseStatus::OUT_OF_RANGE,
      (int)parseSingleAllocation(0.5f, 50000.0f, 50000.0f, 100000001UL, config, rejected));
  TEST_ASSERT_EQUAL_STRING("durationMs", rejected);
}

void test_scheduled_dose_at_daily_unlimited_is_not_zeroed() {
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OK,
                        (int)parseResponse(kWidenedScheduleResponse, config, rejected));
  const DeviceSchedule &schedule = config.schedules[0];
  const ScheduleAllocation &allocation = schedule.allocations[0];

  DeviceConfig device = defaultDeviceConfig();
  device.maxGramsPerDay = 0.0f;  // unlimited
  device.maxDispenseMs = 3600000.0f;
  DispenseLimits limits;
  limits.minGapMs = 1000UL;
  limits.maxPerHour = 0;
  limits.maxGramsPerDose = effectiveMaxGramsPerDoseAtRate(device, schedule.gramsPerSecond);
  limits.maxGramsPerDay = device.maxGramsPerDay;
  limits.maxDispenseMs = (unsigned long)device.maxDispenseMs;
  limits.minPulseMs = (unsigned long)device.motorMinPulseMs;

  // The schedule path's explicit-duration bound is relay time only at daily 0,
  // never zero, and the shared gate accepts the scheduled dose.
  TEST_ASSERT_EQUAL_FLOAT(14400.0f, limits.maxGramsPerDose);
  DispenseGate gate;
  gate.configure(limits);
  TEST_ASSERT_EQUAL_INT((int)Refusal::NONE,
                        (int)gate.evaluate(1000, allocation.grams, allocation.durationMs,
                                          100000.0f, limits));
}

void test_weekday_mask_monday_bit_zero() {
  TEST_ASSERT_EQUAL_INT(2, scheduleWeekdaySunday0(2026, 12, 15));  // Tuesday
  FarmLocalTime monday = {2026, 12, 14, 360};
  TEST_ASSERT_TRUE(scheduleDayAllowed(0b0000001, monday));
  TEST_ASSERT_FALSE(scheduleDayAllowed(0b0000010, monday));
  FarmLocalTime sunday = {2026, 12, 20, 360};
  TEST_ASSERT_TRUE(scheduleDayAllowed(0b1000000, sunday));
  TEST_ASSERT_FALSE(scheduleDayAllowed(0b0111111, sunday));
}

void test_due_allocation_respects_weekday_and_fired_flag() {
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OK,
                        (int)parseResponse(kValidResponse, config, rejected));
  DeviceSchedule &first = config.schedules[0];  // daysOfWeek 31 = Mon..Fri
  FarmLocalTime monday = {2026, 12, 14, 6 * 60};
  FarmLocalTime saturday = {2026, 12, 19, 6 * 60};

  TEST_ASSERT_EQUAL_INT(0, scheduleDueAllocation(first, monday));
  TEST_ASSERT_EQUAL_INT(-1, scheduleDueAllocation(first, saturday));

  first.allocations[0].firedToday = true;
  TEST_ASSERT_EQUAL_INT(-1, scheduleDueAllocation(first, monday));

  FarmLocalTime later = {2026, 12, 14, 12 * 60};
  TEST_ASSERT_EQUAL_INT(1, scheduleDueAllocation(first, later));
}

void test_execution_key_is_deterministic() {
  char key[180];
  char again[180];
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OK,
                        (int)parseResponse(kValidResponse, config, rejected));
  FarmLocalTime day = {2026, 12, 14, 360};
  TEST_ASSERT_TRUE(buildExecutionKey("68:09:47:25:E1:80", config.schedules[0], day, 6, 0, key,
                                     sizeof(key)));
  TEST_ASSERT_TRUE(buildExecutionKey("68:09:47:25:E1:80", config.schedules[0], day, 6, 0, again,
                                     sizeof(again)));
  TEST_ASSERT_EQUAL_STRING("68:09:47:25:E1:80:sched-a:20261214:06:00", key);
  TEST_ASSERT_EQUAL_STRING(key, again);
  // A too-small buffer fails instead of truncating an execution key.
  char tiny[10];
  TEST_ASSERT_FALSE(buildExecutionKey("device", config.schedules[0], day, 6, 0, tiny,
                                      sizeof(tiny)));
}

void test_fired_mask_round_trip_and_restore() {
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OK,
                        (int)parseResponse(kValidResponse, config, rejected));
  config.schedules[0].allocations[0].firedToday = true;
  config.schedules[1].allocations[0].firedToday = true;
  const uint64_t mask = scheduleFiredMask(config);
  TEST_ASSERT_TRUE(mask == (1ULL | (1ULL << 2)));

  ScheduleConfig restored = emptyScheduleConfig();
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OK,
                        (int)parseResponse(kValidResponse, restored, rejected));
  scheduleRestoreFiredMask(restored, mask);
  TEST_ASSERT_TRUE(restored.schedules[0].allocations[0].firedToday);
  TEST_ASSERT_FALSE(restored.schedules[0].allocations[1].firedToday);
  TEST_ASSERT_TRUE(restored.schedules[1].allocations[0].firedToday);
}

void test_restore_cached_payload_requires_matching_rev_and_checksum() {
  JsonDocument response;
  TEST_ASSERT_FALSE(deserializeJson(response, kValidResponse));
  JsonDocument payload;
  deserializeJson(payload, kValidResponse);  // replace below with the nested config copy
  JsonObjectConst configObject = response["config"].as<JsonObjectConst>();
  JsonDocument cached;
  cached.set(configObject);
  ScheduleConfig config = emptyScheduleConfig();
  const char *rejected = nullptr;
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OK,
                        (int)restoreScheduleConfig(cached, 7, kChecksum, config, &rejected));
  TEST_ASSERT_EQUAL_UINT8(2, config.scheduleCount);
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::OUT_OF_RANGE,
                        (int)restoreScheduleConfig(cached, 8, kChecksum, config, &rejected));
  TEST_ASSERT_EQUAL_INT((int)ScheduleParseStatus::MALFORMED,
                        (int)restoreScheduleConfig(cached, 7, "short", config, &rejected));
}

int main(int argc, char **argv) {
  UNITY_BEGIN();
  RUN_TEST(test_valid_multi_schedule_payload_parses);
  RUN_TEST(test_paused_payload_is_valid_and_has_no_schedules);
  RUN_TEST(test_paused_payload_with_schedules_is_rejected);
  RUN_TEST(test_response_envelope_must_match_payload);
  RUN_TEST(test_invalid_schedule_fields_are_rejected_without_partial_apply);
  RUN_TEST(test_envelope_limits_reject_oversized_schedules);
  RUN_TEST(test_widened_schedule_envelope_accepts_values_above_old_caps);
  RUN_TEST(test_widened_schedule_envelope_rejects_absurd_values);
  RUN_TEST(test_scheduled_dose_at_daily_unlimited_is_not_zeroed);
  RUN_TEST(test_weekday_mask_monday_bit_zero);
  RUN_TEST(test_due_allocation_respects_weekday_and_fired_flag);
  RUN_TEST(test_execution_key_is_deterministic);
  RUN_TEST(test_fired_mask_round_trip_and_restore);
  RUN_TEST(test_restore_cached_payload_requires_matching_rev_and_checksum);
  return UNITY_END();
}
