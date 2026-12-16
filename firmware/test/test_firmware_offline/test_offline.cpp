/*
  Native (host) tests for the Plan A offline control rules (issue #1052).

  Run with:  pio test -d firmware -e native
  No board, no network, no database. These tests cover the firmware-enforced
  rules behind the ESP32 hotspot API: per-request limits, the 300 s relay cap,
  the daily budget (5,000 g or hopper capacity if lower), request-id
  idempotency, the offline schedule/sampling-day JSON, the clock-not-set pause,
  device-key comparison and the localhost CORS origin allowlist.
*/
#include <unity.h>

#include <ArduinoJson.h>
#include <math.h>
#include <string.h>

#include "../../firmware-main/offline.h"

using namespace fw;

// Test-only device keys built at runtime as repeating non-secret hex patterns
// (no credential-shaped string literal in the source).
static char kKey[33];
static char kKeyUpper[33];
static char kKeyLastUpper[33];

static char hexDigit(int value, bool upper) {
  if (value < 10) return (char)('0' + value);
  return (char)((upper ? 'A' : 'a') + (value - 10));
}

void setUp(void) {
  for (int i = 0; i < 32; i++) {
    const int digit = i % 16;
    kKey[i] = hexDigit(digit, false);
    kKeyUpper[i] = hexDigit(digit, true);
  }
  kKey[32] = '\0';
  kKeyUpper[32] = '\0';
  memcpy(kKeyLastUpper, kKey, 33);
  kKeyLastUpper[31] = 'F';
}
void tearDown(void) {}

// ---------------------------------------------------------------- feed limits

void test_feed_limits_per_request_and_relay_time(void) {
  // 1,000 g at 4 g/s = 250,000 ms: allowed (both caps inside bounds).
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::OK,
                        (int)offlineCheckFeed(1000.0f, 4.0f, 0.0f, 5000.0f, false));
  // 1,001 g is rejected even when the daily and time budgets would allow it.
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::REQUEST_TOO_LARGE,
                        (int)offlineCheckFeed(1001.0f, 4.0f, 0.0f, 5000.0f, false));
  TEST_ASSERT_EQUAL_STRING("grams_out_of_range",
                           offlineFeedCheckReason(OfflineFeedCheck::REQUEST_TOO_LARGE));

  // 1,000 g at 2 g/s = 500,000 ms: over the default 300,000 ms per-dispense cap.
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::DURATION_TOO_LONG,
                        (int)offlineCheckFeed(1000.0f, 2.0f, 0.0f, 5000.0f, false));
  TEST_ASSERT_EQUAL_STRING("dose_time_exceeds_cap",
                           offlineFeedCheckReason(OfflineFeedCheck::DURATION_TOO_LONG));
  // #1049: a device max_dispense_ms above the default raises the offline cap.
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::OK,
                        (int)offlineCheckFeed(1000.0f, 2.0f, 0.0f, 5000.0f, false,
                                              600000UL));
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::DURATION_TOO_LONG,
                        (int)offlineCheckFeed(1000.0f, 2.0f, 0.0f, 5000.0f, false,
                                              400000UL));
  // #1065: max_dispense_ms = 0 removes the offline relay-time cap.
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::OK,
                        (int)offlineCheckFeed(1000.0f, 2.0f, 0.0f, 5000.0f, false, 0UL));

  // Zero/negative/NaN grams are invalid.
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::INVALID_GRAMS,
                        (int)offlineCheckFeed(0.0f, 4.0f, 0.0f, 5000.0f, false));
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::INVALID_GRAMS,
                        (int)offlineCheckFeed(-1.0f, 4.0f, 0.0f, 5000.0f, false));
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::INVALID_GRAMS,
                        (int)offlineCheckFeed(NAN, 4.0f, 0.0f, 5000.0f, false));
}

void test_daily_budget_and_hopper_capacity(void) {
  // 5,000 g default when no hopper capacity is set.
  TEST_ASSERT_EQUAL_FLOAT(5000.0f, offlineEffectiveDailyLimitG(5000.0f, 0.0f));
  // Hopper capacity is lower than 5,000 g: it wins.
  TEST_ASSERT_EQUAL_FLOAT(1200.0f, offlineEffectiveDailyLimitG(5000.0f, 1200.0f));
  // Server-resolved cap is lower: it wins over both the default and a big hopper.
  TEST_ASSERT_EQUAL_FLOAT(2000.0f, offlineEffectiveDailyLimitG(2000.0f, 7000.0f));
  // Lower of server cap and hopper capacity.
  TEST_ASSERT_EQUAL_FLOAT(1200.0f, offlineEffectiveDailyLimitG(2000.0f, 1200.0f));
  // #1049: a configured cap above the old 5,000 g Plan A ceiling is honored.
  TEST_ASSERT_EQUAL_FLOAT(9000.0f, offlineEffectiveDailyLimitG(9000.0f, 0.0f));
  TEST_ASSERT_EQUAL_FLOAT(7000.0f, offlineEffectiveDailyLimitG(9000.0f, 7000.0f));
  // #1049: zero is the explicit unlimited sentinel and is never re-capped by
  // the Plan A default or the local hopper capacity.
  TEST_ASSERT_EQUAL_FLOAT(0.0f, offlineEffectiveDailyLimitG(0.0f, 1200.0f));
  TEST_ASSERT_EQUAL_FLOAT(0.0f, offlineEffectiveDailyLimitG(0.0f, 0.0f));
  // Missing/invalid configured cap falls back to the 5,000 g Plan A default.
  TEST_ASSERT_EQUAL_FLOAT(5000.0f, offlineEffectiveDailyLimitG(NAN, 0.0f));
  TEST_ASSERT_EQUAL_FLOAT(1200.0f, offlineEffectiveDailyLimitG(-1.0f, 1200.0f));
  // Unlimited uses the finite 50,000 g #1049 sanity bound for numeric clients.
  TEST_ASSERT_EQUAL_FLOAT(49900.0f, offlineDailyRemainingG(100.0f, 0.0f));
  TEST_ASSERT_EQUAL_FLOAT(1200.0f, offlineDailyRemainingG(0.0f, 1200.0f));
  TEST_ASSERT_EQUAL_FLOAT(200.0f, offlineDailyRemainingG(1000.0f, 1200.0f));
  TEST_ASSERT_EQUAL_FLOAT(0.0f, offlineDailyRemainingG(1300.0f, 1200.0f));

  // Daily cap boundary and plan accumulation.
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::OK,
                        (int)offlineCheckFeed(1000.0f, 4.0f, 4000.0f, 5000.0f, false));
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::DAILY_CAP,
                        (int)offlineCheckFeed(1000.0f, 4.0f, 4001.0f, 5000.0f, false));
  TEST_ASSERT_EQUAL_STRING("daily_gram_cap_exceeded",
                           offlineFeedCheckReason(OfflineFeedCheck::DAILY_CAP));
  // Hopper capacity 1,200 g: 200 g used leaves 1,000 g, one more gram is refused.
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::OK,
                        (int)offlineCheckFeed(1000.0f, 4.0f, 200.0f, 1200.0f, false));
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::DAILY_CAP,
                        (int)offlineCheckFeed(1000.0f, 4.0f, 201.0f, 1200.0f, false));
  // #1049: a zero daily limit is unlimited in the offline precheck too.
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::OK,
                        (int)offlineCheckFeed(1000.0f, 4.0f, 49900.0f, 0.0f, false));
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::OK,
                        (int)offlineCheckFeed(100.0f, 4.0f, 100000.0f, 0.0f, false));
}

void test_sampling_day_blocks_feeding(void) {
  TEST_ASSERT_EQUAL_INT((int)OfflineFeedCheck::SAMPLING_DAY,
                        (int)offlineCheckFeed(100.0f, 4.0f, 0.0f, 5000.0f, true));
  TEST_ASSERT_EQUAL_STRING("sampling_day",
                           offlineFeedCheckReason(OfflineFeedCheck::SAMPLING_DAY));
  TEST_ASSERT_EQUAL_STRING("sampling_day", refusalReason(Refusal::SAMPLING_DAY));
}

// ---------------------------------------------------------------- idempotency

void test_request_id_validation(void) {
  TEST_ASSERT_TRUE(offlineRequestIdValid("req-1"));
  TEST_ASSERT_TRUE(offlineRequestIdValid("550e8400-e29b-41d4-a716-446655440000"));
  TEST_ASSERT_FALSE(offlineRequestIdValid(""));
  TEST_ASSERT_FALSE(offlineRequestIdValid(nullptr));
  TEST_ASSERT_FALSE(offlineRequestIdValid("has space"));
  char tooLong[kOfflineRequestIdMaxLen + 2];
  memset(tooLong, 'a', sizeof(tooLong) - 1);
  tooLong[sizeof(tooLong) - 1] = '\0';
  TEST_ASSERT_FALSE(offlineRequestIdValid(tooLong));
}

void test_repeated_request_id_is_found_and_never_duplicated(void) {
  OfflineRequestLog log;
  OfflineRequestRecord record;
  memset(&record, 0, sizeof(record));
  strncpy(record.id, "req-1", sizeof(record.id) - 1);
  record.accepted = true;
  record.grams = 50.0f;
  record.epoch = 1234;
  TEST_ASSERT_TRUE(log.add(record));
  TEST_ASSERT_TRUE(log.contains("req-1"));
  const OfflineRequestRecord *found = log.find("req-1");
  TEST_ASSERT_NOT_NULL(found);
  TEST_ASSERT_TRUE(found->accepted);
  TEST_ASSERT_EQUAL_FLOAT(50.0f, found->grams);

  // Updating the same id replaces the result instead of adding a second slot.
  record.accepted = false;
  strncpy(record.reason, "daily_gram_cap_exceeded", sizeof(record.reason) - 1);
  TEST_ASSERT_TRUE(log.add(record));
  TEST_ASSERT_EQUAL_UINT32(1, (uint32_t)log.count());
  TEST_ASSERT_FALSE(log.find("req-1")->accepted);
  TEST_ASSERT_EQUAL_STRING("daily_gram_cap_exceeded", log.find("req-1")->reason);

  // Unknown id is not present; invalid id cannot be added.
  TEST_ASSERT_FALSE(log.contains("req-2"));
  record.id[0] = '\0';
  TEST_ASSERT_FALSE(log.add(record));
}

void test_request_log_evicts_oldest_when_full(void) {
  OfflineRequestLog log;
  for (size_t i = 0; i < OfflineRequestLog::capacity(); i++) {
    OfflineRequestRecord record;
    memset(&record, 0, sizeof(record));
    snprintf(record.id, sizeof(record.id), "id-%u", (unsigned)i);
    record.accepted = true;
    record.grams = (float)i;
    record.epoch = (uint32_t)i;
    TEST_ASSERT_TRUE(log.add(record));
  }
  TEST_ASSERT_EQUAL_UINT32((uint32_t)OfflineRequestLog::capacity(), (uint32_t)log.count());
  TEST_ASSERT_TRUE(log.contains("id-0"));
  OfflineRequestRecord extra;
  memset(&extra, 0, sizeof(extra));
  strncpy(extra.id, "newest", sizeof(extra.id) - 1);
  extra.accepted = true;
  TEST_ASSERT_TRUE(log.add(extra));
  TEST_ASSERT_EQUAL_UINT32((uint32_t)OfflineRequestLog::capacity(), (uint32_t)log.count());
  TEST_ASSERT_FALSE(log.contains("id-0"));
  TEST_ASSERT_TRUE(log.contains("id-1"));
  TEST_ASSERT_TRUE(log.contains("newest"));
}

// ---------------------------------------------------------------- schedule

void test_schedule_put_times_grams_sampling_and_hopper(void) {
  JsonDocument doc;
  const DeserializationError error = deserializeJson(
      doc,
      "{\"times\":[\"19:00\",\"06:00\"],\"grams_per_feeding\":150,"
      "\"sampling_days\":[\"2026-12-18\",\"2026-12-19\"],"
      "\"hopper_capacity_g\":1200,\"farm_offset_minutes\":480}");
  TEST_ASSERT_FALSE(error);
  const OfflineScheduleData current = defaultOfflineSchedule();
  OfflineScheduleData out;
  const char *bad = nullptr;
  TEST_ASSERT_TRUE(parseOfflineScheduleJson(doc, current, out, &bad, true));
  TEST_ASSERT_NULL(bad);
  TEST_ASSERT_TRUE(out.overrideActive);
  TEST_ASSERT_EQUAL_UINT8(2, out.timeCount);
  TEST_ASSERT_EQUAL_UINT8(6, out.times[0].hour);
  TEST_ASSERT_EQUAL_UINT8(0, out.times[0].minute);
  TEST_ASSERT_EQUAL_UINT8(19, out.times[1].hour);
  TEST_ASSERT_EQUAL_FLOAT(150.0f, out.gramsPerFeeding);
  TEST_ASSERT_EQUAL_UINT8(2, out.samplingDayCount);
  TEST_ASSERT_EQUAL_UINT32(20261218UL, out.samplingDays[0]);
  TEST_ASSERT_EQUAL_UINT32(20261219UL, out.samplingDays[1]);
  TEST_ASSERT_EQUAL_FLOAT(1200.0f, out.hopperCapacityG);
  TEST_ASSERT_EQUAL_INT(480, out.farmOffsetMinutes);
  TEST_ASSERT_TRUE(offlineIsSamplingDay(out, 20261218UL));
  TEST_ASSERT_FALSE(offlineIsSamplingDay(out, 20261220UL));
}

void test_schedule_put_rejects_bad_values_all_or_nothing(void) {
  const OfflineScheduleData current = defaultOfflineSchedule();
  OfflineScheduleData out = current;
  const char *bad = nullptr;

  JsonDocument doc;
  // Duplicate time.
  deserializeJson(doc, "{\"times\":[\"06:00\",\"06:00\"]}");
  TEST_ASSERT_FALSE(parseOfflineScheduleJson(doc, current, out, &bad, true));
  TEST_ASSERT_EQUAL_STRING("times", bad);
  // Malformed time.
  bad = nullptr;
  deserializeJson(doc, "{\"times\":[\"6:00\"]}");
  TEST_ASSERT_FALSE(parseOfflineScheduleJson(doc, current, out, &bad, true));
  TEST_ASSERT_EQUAL_STRING("times", bad);
  // 25 times is over the schedule bound.
  bad = nullptr;
  deserializeJson(doc,
      "{\"times\":[\"00:00\",\"01:00\",\"02:00\",\"03:00\",\"04:00\",\"05:00\","
      "\"06:00\",\"07:00\",\"08:00\",\"09:00\",\"10:00\",\"11:00\",\"12:00\","
      "\"13:00\",\"14:00\",\"15:00\",\"16:00\",\"17:00\",\"18:00\",\"19:00\","
      "\"20:00\",\"21:00\",\"22:00\",\"23:00\",\"00:00\"]}");
  TEST_ASSERT_FALSE(parseOfflineScheduleJson(doc, current, out, &bad, true));
  TEST_ASSERT_EQUAL_STRING("times", bad);
  // 1,001 g per feeding exceeds the offline per-request ceiling.
  bad = nullptr;
  deserializeJson(doc, "{\"grams_per_feeding\":1001}");
  TEST_ASSERT_FALSE(parseOfflineScheduleJson(doc, current, out, &bad, true));
  TEST_ASSERT_EQUAL_STRING("grams_per_feeding", bad);
  // Invalid calendar date (2026 is not a leap year).
  bad = nullptr;
  deserializeJson(doc, "{\"sampling_days\":[\"2026-02-29\"]}");
  TEST_ASSERT_FALSE(parseOfflineScheduleJson(doc, current, out, &bad, true));
  TEST_ASSERT_EQUAL_STRING("sampling_days", bad);
  // Empty times without pause is invalid; with pause it is allowed.
  bad = nullptr;
  deserializeJson(doc, "{\"times\":[]}");
  TEST_ASSERT_FALSE(parseOfflineScheduleJson(doc, current, out, &bad, true));
  TEST_ASSERT_EQUAL_STRING("times", bad);
  bad = nullptr;
  deserializeJson(doc, "{\"times\":[],\"paused\":true}");
  TEST_ASSERT_TRUE(parseOfflineScheduleJson(doc, current, out, &bad, true));
  TEST_ASSERT_TRUE(out.paused);
  TEST_ASSERT_EQUAL_UINT8(0, out.timeCount);
  // A failed parse leaves the caller's output untouched.
  OfflineScheduleData untouched;
  memset(&untouched, 0x5A, sizeof(untouched));
  OfflineScheduleData copy = untouched;
  bad = nullptr;
  deserializeJson(doc, "{\"hopper_capacity_g\":-5}");
  TEST_ASSERT_FALSE(parseOfflineScheduleJson(doc, current, untouched, &bad, true));
  TEST_ASSERT_EQUAL_STRING("hopper_capacity_g", bad);
  TEST_ASSERT_EQUAL_MEMORY(&copy, &untouched, sizeof(untouched));
}

void test_schedule_partial_update_keeps_unspecified_fields(void) {
  JsonDocument doc;
  deserializeJson(doc, "{\"paused\":true}");
  OfflineScheduleData current = defaultOfflineSchedule();
  current.gramsPerFeeding = 120.0f;
  current.hopperCapacityG = 1500.0f;
  current.samplingDayCount = 1;
  current.samplingDays[0] = 20261218UL;
  OfflineScheduleData out;
  const char *bad = nullptr;
  TEST_ASSERT_TRUE(parseOfflineScheduleJson(doc, current, out, &bad, true));
  TEST_ASSERT_TRUE(out.paused);
  TEST_ASSERT_EQUAL_UINT8(2, out.timeCount);
  TEST_ASSERT_EQUAL_FLOAT(120.0f, out.gramsPerFeeding);
  TEST_ASSERT_EQUAL_FLOAT(1500.0f, out.hopperCapacityG);
  TEST_ASSERT_EQUAL_UINT8(1, out.samplingDayCount);

  // Explicit null clears the optional hopper capacity in a patch.
  deserializeJson(doc, "{\"hopper_capacity_g\":null}");
  bad = nullptr;
  TEST_ASSERT_TRUE(parseOfflineScheduleJson(doc, out, out, &bad, true));
  TEST_ASSERT_EQUAL_FLOAT(0.0f, out.hopperCapacityG);
}

void test_schedule_json_roundtrip_with_override_flag(void) {
  OfflineScheduleData original = defaultOfflineSchedule();
  original.overrideActive = true;
  original.paused = false;
  original.timeCount = 2;
  original.times[0] = {8, 30};
  original.times[1] = {17, 45};
  original.gramsPerFeeding = 200.0f;
  original.samplingDayCount = 1;
  original.samplingDays[0] = 20261218UL;
  original.hopperCapacityG = 1250.0f;
  original.farmOffsetMinutes = 480;

  JsonDocument doc;
  writeOfflineScheduleJson(original, doc.to<JsonObject>());
  char json[1024];
  memset(json, 0, sizeof(json));
  serializeJson(doc, json, sizeof(json));

  JsonDocument parsedDoc;
  TEST_ASSERT_FALSE(deserializeJson(parsedDoc, json));
  OfflineScheduleData restored;
  const char *bad = nullptr;
  TEST_ASSERT_TRUE(parseOfflineScheduleJson(parsedDoc, defaultOfflineSchedule(), restored,
                                            &bad, false));
  TEST_ASSERT_TRUE(restored.overrideActive);
  TEST_ASSERT_EQUAL_UINT8(2, restored.timeCount);
  TEST_ASSERT_EQUAL_UINT8(8, restored.times[0].hour);
  TEST_ASSERT_EQUAL_UINT8(30, restored.times[0].minute);
  TEST_ASSERT_EQUAL_FLOAT(200.0f, restored.gramsPerFeeding);
  TEST_ASSERT_EQUAL_UINT8(1, restored.samplingDayCount);
  TEST_ASSERT_EQUAL_UINT32(20261218UL, restored.samplingDays[0]);
  TEST_ASSERT_EQUAL_FLOAT(1250.0f, restored.hopperCapacityG);
}

// ---------------------------------------------------------------- clock / date

void test_clock_not_set_pauses_schedule_and_sampling_dates(void) {
  TEST_ASSERT_FALSE(offlineClockValid(false, 2026));
  TEST_ASSERT_FALSE(offlineClockValid(true, 2000));   // DS3231 lost-power default
  TEST_ASSERT_FALSE(offlineClockValid(true, 2023));
  TEST_ASSERT_TRUE(offlineClockValid(true, 2024));
  TEST_ASSERT_TRUE(offlineClockValid(true, 2026));

  // Scheduled feeding requires a valid clock, not paused, not a sampling day.
  TEST_ASSERT_TRUE(offlineScheduleRunnable(true, false, false));
  TEST_ASSERT_FALSE(offlineScheduleRunnable(false, false, false));
  TEST_ASSERT_FALSE(offlineScheduleRunnable(true, true, false));
  TEST_ASSERT_FALSE(offlineScheduleRunnable(true, false, true));

  uint32_t key = 0;
  TEST_ASSERT_TRUE(offlineParseDateKey("2026-12-18", key));
  TEST_ASSERT_EQUAL_UINT32(20261218UL, key);
  TEST_ASSERT_TRUE(offlineParseDateKey("20261218", key));
  TEST_ASSERT_EQUAL_UINT32(20261218UL, key);
  TEST_ASSERT_FALSE(offlineParseDateKey("2026-02-30", key));
  TEST_ASSERT_FALSE(offlineParseDateKey("2023-12-18", key));  // before 2024 floor
  TEST_ASSERT_FALSE(offlineParseDateKey("18-12-2026", key));
  TEST_ASSERT_TRUE(offlineParseDateKey("2024-02-29", key));   // leap year

  char formatted[12];
  offlineFormatDateKey(20261218UL, formatted, sizeof(formatted));
  TEST_ASSERT_EQUAL_STRING("2026-12-18", formatted);
}

// ---------------------------------------------------------------- key / CORS

void test_device_key_format_and_compare(void) {
  TEST_ASSERT_TRUE(offlineKeyFormatValid(kKey));
  TEST_ASSERT_TRUE(offlineKeyFormatValid(kKeyUpper));
  TEST_ASSERT_FALSE(offlineKeyFormatValid(""));
  TEST_ASSERT_FALSE(offlineKeyFormatValid("0123456789abcdef"));
  TEST_ASSERT_FALSE(offlineKeyFormatValid("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"));
  TEST_ASSERT_FALSE(offlineKeyFormatValid(nullptr));

  TEST_ASSERT_TRUE(offlineKeyEquals(kKey, kKey));
  TEST_ASSERT_FALSE(offlineKeyEquals(kKeyLastUpper, kKey));
  TEST_ASSERT_FALSE(offlineKeyEquals("", kKey));
  TEST_ASSERT_FALSE(offlineKeyEquals(kKey, nullptr));
  TEST_ASSERT_FALSE(offlineKeyEquals(nullptr, kKey));
  TEST_ASSERT_FALSE(offlineKeyEquals("short", kKey));
}

void test_cors_allows_localhost_and_loopback_only(void) {
  TEST_ASSERT_TRUE(offlineLocalhostOrigin("http://localhost"));
  TEST_ASSERT_TRUE(offlineLocalhostOrigin("http://localhost:3000"));
  TEST_ASSERT_TRUE(offlineLocalhostOrigin("http://localhost:5173"));
  TEST_ASSERT_TRUE(offlineLocalhostOrigin("http://127.0.0.1"));
  TEST_ASSERT_TRUE(offlineLocalhostOrigin("http://127.0.0.1:8080"));

  TEST_ASSERT_FALSE(offlineLocalhostOrigin(nullptr));
  TEST_ASSERT_FALSE(offlineLocalhostOrigin(""));
  TEST_ASSERT_FALSE(offlineLocalhostOrigin("https://localhost:3000"));
  TEST_ASSERT_FALSE(offlineLocalhostOrigin("http://localhost.evil.com"));
  TEST_ASSERT_FALSE(offlineLocalhostOrigin("http://localhost:"));
  TEST_ASSERT_FALSE(offlineLocalhostOrigin("http://localhost:abc"));
  TEST_ASSERT_FALSE(offlineLocalhostOrigin("http://localhost:3000/path"));
  TEST_ASSERT_FALSE(offlineLocalhostOrigin("http://192.168.4.1"));
  TEST_ASSERT_FALSE(offlineLocalhostOrigin("https://pakaonai.syntaxure.dev"));
}

int main(int, char **) {
  UNITY_BEGIN();
  RUN_TEST(test_feed_limits_per_request_and_relay_time);
  RUN_TEST(test_daily_budget_and_hopper_capacity);
  RUN_TEST(test_sampling_day_blocks_feeding);
  RUN_TEST(test_request_id_validation);
  RUN_TEST(test_repeated_request_id_is_found_and_never_duplicated);
  RUN_TEST(test_request_log_evicts_oldest_when_full);
  RUN_TEST(test_schedule_put_times_grams_sampling_and_hopper);
  RUN_TEST(test_schedule_put_rejects_bad_values_all_or_nothing);
  RUN_TEST(test_schedule_partial_update_keeps_unspecified_fields);
  RUN_TEST(test_schedule_json_roundtrip_with_override_flag);
  RUN_TEST(test_clock_not_set_pauses_schedule_and_sampling_dates);
  RUN_TEST(test_device_key_format_and_compare);
  RUN_TEST(test_cors_allows_localhost_and_loopback_only);
  return UNITY_END();
}
