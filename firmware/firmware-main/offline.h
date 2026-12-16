/*
  OptiFeed / PakaonAI - offline control pure logic (issue #1052, Plan A)
  -----------------------------------------------------------------------
  Host-testable rules behind the ESP32 offline hotspot API. Nothing here
  touches a pin, the filesystem or the network; the sketch owns persistence
  (LittleFS) and HTTP transport, and this header owns the limits, the
  idempotency log, the offline schedule/sampling-day model and the CORS/key
  helpers. Covered by firmware/test/test_firmware_offline.

  Firmware-enforced offline rules:
  - every POST/PUT needs the device key (X-Device-Key);
  - the configured relay-time cap per dispense (default 300,000 ms; #1049
    raises/lowers it within the config envelope);
  - 1,000 g maximum per request;
  - the configured daily cap (default 5,000 g, 0 = unlimited; #1049) or the
    local hopper capacity when lower (finite caps only);
  - a repeated request id never feeds twice;
  - no feeding on sampling days;
  - scheduled feeding pauses when the clock is not set.
*/
#pragma once

#include <ArduinoJson.h>
#include <math.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "safety.h"

namespace fw {

// ---------------------------------------------------------------------------
// Constants (Plan A defaults; #1049 deviceConfig overrides the daily and
// relay-time bounds, including 0 = unlimited for the daily cap).
// ---------------------------------------------------------------------------
static const char *const kOfflineApName = "PakaonAI-Feeder";
static const long kOfflineMaxDispenseMs = 300000L;   // Plan A default; #1049 config
static const float kOfflineMaxGramsPerRequest = 1000.0f;
static const float kOfflineMaxGramsPerDay = 5000.0f;  // Plan A default; #1049 config
static const float kOfflineMaxHopperCapacityG = 50000.0f;
static const uint8_t kOfflineMaxScheduleTimes = 24;
static const uint8_t kOfflineMaxSamplingDays = 32;
static const uint8_t kOfflineMaxHistory = 64;
static const uint8_t kOfflineMaxRequestIds = 48;
static const uint8_t kOfflineRequestIdMaxLen = 64;
static const int kOfflineMinYear = 2024;
static const int kOfflineMaxYear = 2100;
static const int kOfflineDefaultFarmOffsetMinutes = 480;

// ---------------------------------------------------------------------------
// Clock and daily budget
// ---------------------------------------------------------------------------
// A DS3231 with a lost battery reads 2000-01-01; that is not a set clock.
// Scheduled feeding pauses unless the RTC is present and holds a plausible year.
inline bool offlineClockValid(bool rtcPresent, int year) {
  return rtcPresent && year >= kOfflineMinYear && year <= kOfflineMaxYear;
}

// The daily ceiling follows the #1049 contract:
// - configuredDailyCapG == 0 is the explicit unlimited sentinel and stays 0;
//   neither the Plan A default nor the local hopper capacity re-imposes a cap;
// - a positive configured cap (up to the #1049 50,000 g envelope) is honored,
//   lowered by the hopper capacity when that is set and lower;
// - a missing/invalid configured cap falls back to the Plan A default 5,000 g.
// A zero/negative/missing hopper capacity means "not set".
inline float offlineEffectiveDailyLimitG(float configuredDailyCapG, float hopperCapacityG) {
  if (isfinite(configuredDailyCapG) && configuredDailyCapG == 0.0f) {
    return 0.0f;  // #1049: unlimited, never turned back into a cap
  }
  float limit = kOfflineMaxGramsPerDay;
  if (isfinite(configuredDailyCapG) && configuredDailyCapG > 0.0f) {
    limit = configuredDailyCapG;
  }
  if (isfinite(hopperCapacityG) && hopperCapacityG > 0.0f &&
      hopperCapacityG < limit) {
    limit = hopperCapacityG;
  }
  return limit;
}

inline float offlineDailyRemainingG(float dailyDispensedG, float dailyLimitG) {
  if (!isfinite(dailyDispensedG) || !isfinite(dailyLimitG) || dailyLimitG < 0.0f) {
    return 0.0f;
  }
  // #1049: 0 = unlimited. Expose the #1049 finite sanity bound (50,000 g) so
  // numeric API consumers never see NaN/Infinity; callers also expose
  // `daily_unlimited: true` on /api/status.
  const float limit = dailyLimitG > 0.0f ? dailyLimitG : kOfflineMaxHopperCapacityG;
  const float remaining = limit - dailyDispensedG;
  return remaining > 0.0f ? remaining : 0.0f;
}

// ---------------------------------------------------------------------------
// Offline feed request rules
// ---------------------------------------------------------------------------
enum class OfflineFeedCheck : uint8_t {
  OK = 0,
  INVALID_GRAMS,
  REQUEST_TOO_LARGE,
  DURATION_TOO_LONG,
  DAILY_CAP,
  SAMPLING_DAY,
};

inline const char *offlineFeedCheckReason(OfflineFeedCheck check) {
  switch (check) {
    case OfflineFeedCheck::OK: return "none";
    case OfflineFeedCheck::INVALID_GRAMS: return "grams_out_of_range";
    case OfflineFeedCheck::REQUEST_TOO_LARGE: return "grams_out_of_range";
    case OfflineFeedCheck::DURATION_TOO_LONG: return "dose_time_exceeds_cap";
    case OfflineFeedCheck::DAILY_CAP: return "daily_gram_cap_exceeded";
    case OfflineFeedCheck::SAMPLING_DAY: return "sampling_day";
    default: return "refused";
  }
}

inline OfflineFeedCheck offlineCheckFeed(
    float grams, float gramsPerSecond, float dailyDispensedG, float dailyLimitG,
    bool samplingDay,
    unsigned long maxDispenseMs = (unsigned long)kOfflineMaxDispenseMs) {
  if (!isfinite(grams) || !(grams > 0.0f)) return OfflineFeedCheck::INVALID_GRAMS;
  if (grams > kOfflineMaxGramsPerRequest + 0.0001f) {
    return OfflineFeedCheck::REQUEST_TOO_LARGE;
  }
  const float rate = (isfinite(gramsPerSecond) && gramsPerSecond > 0.0f)
                         ? gramsPerSecond
                         : 4.0f;
  const double durationMs = ((double)grams / (double)rate) * 1000.0;
  if (maxDispenseMs > 0 &&
      (!isfinite(durationMs) || durationMs > (double)maxDispenseMs + 0.0001)) {
    return OfflineFeedCheck::DURATION_TOO_LONG;
  }
  if (samplingDay) return OfflineFeedCheck::SAMPLING_DAY;
  if (!isfinite(dailyDispensedG) || !isfinite(dailyLimitG) || dailyLimitG < 0.0f) {
    return OfflineFeedCheck::DAILY_CAP;
  }
  // #1049: dailyLimitG == 0 means unlimited, so skip the daily cap check.
  if (dailyLimitG > 0.0f && dailyDispensedG + grams > dailyLimitG + 0.0001f) {
    return OfflineFeedCheck::DAILY_CAP;
  }
  return OfflineFeedCheck::OK;
}

// Request ids are opaque client strings (UUIDs, random tokens): 1..64
// printable non-space ASCII characters.
inline bool offlineRequestIdValid(const char *id) {
  if (id == nullptr) return false;
  const size_t length = strlen(id);
  if (length == 0 || length > kOfflineRequestIdMaxLen) return false;
  for (size_t i = 0; i < length; i++) {
    const unsigned char c = (unsigned char)id[i];
    if (c < 0x21 || c > 0x7E) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Idempotency log: bounded ring of processed request ids. The sketch mirrors
// it to LittleFS so a repeated request id never feeds twice even across a
// reboot. Oldest entries are evicted first once the ring is full.
// ---------------------------------------------------------------------------
struct OfflineRequestRecord {
  char id[kOfflineRequestIdMaxLen + 1];
  bool accepted;
  char reason[32];
  float grams;
  uint32_t epoch;
};

class OfflineRequestLog {
 public:
  OfflineRequestLog() { clear(); }

  void clear() {
    count_ = 0;
    memset(entries_, 0, sizeof(entries_));
  }

  size_t count() const { return count_; }
  static size_t capacity() { return kOfflineMaxRequestIds; }

  const OfflineRequestRecord *find(const char *id) const {
    if (id == nullptr) return nullptr;
    for (size_t i = 0; i < count_; i++) {
      if (strcmp(entries_[i].id, id) == 0) return &entries_[i];
    }
    return nullptr;
  }

  bool contains(const char *id) const { return find(id) != nullptr; }

  const OfflineRequestRecord &at(size_t index) const {
    static const OfflineRequestRecord empty = {};
    return index < count_ ? entries_[index] : empty;
  }

  // Adds a new record, or replaces an existing record with the same id.
  bool add(const OfflineRequestRecord &record) {
    if (!offlineRequestIdValid(record.id)) return false;
    for (size_t i = 0; i < count_; i++) {
      if (strcmp(entries_[i].id, record.id) == 0) {
        entries_[i] = record;
        entries_[i].id[kOfflineRequestIdMaxLen] = '\0';
        entries_[i].reason[31] = '\0';
        return true;
      }
    }
    if (count_ >= kOfflineMaxRequestIds) {
      memmove(&entries_[0], &entries_[1],
              sizeof(OfflineRequestRecord) * (kOfflineMaxRequestIds - 1));
      count_ = kOfflineMaxRequestIds - 1;
    }
    entries_[count_] = record;
    entries_[count_].id[kOfflineRequestIdMaxLen] = '\0';
    entries_[count_].reason[31] = '\0';
    count_++;
    return true;
  }

 private:
  OfflineRequestRecord entries_[kOfflineMaxRequestIds];
  size_t count_;
};

// ---------------------------------------------------------------------------
// Schedule model, times and sampling dates
// ---------------------------------------------------------------------------
struct OfflineTimeSlot {
  uint8_t hour;
  uint8_t minute;
};

struct OfflineScheduleData {
  bool paused;
  bool overrideActive;  // an offline PUT changed the local schedule
  uint8_t timeCount;
  OfflineTimeSlot times[kOfflineMaxScheduleTimes];
  float gramsPerFeeding;
  uint8_t samplingDayCount;
  uint32_t samplingDays[kOfflineMaxSamplingDays];  // farm-local YYYYMMDD
  float hopperCapacityG;  // 0 = not set
  int farmOffsetMinutes;
};

inline OfflineScheduleData defaultOfflineSchedule() {
  OfflineScheduleData config;
  memset(&config, 0, sizeof(config));
  config.paused = false;
  config.overrideActive = false;
  config.timeCount = 2;
  config.times[0].hour = 6;
  config.times[0].minute = 0;
  config.times[1].hour = 19;
  config.times[1].minute = 0;
  config.gramsPerFeeding = 150.0f;
  config.samplingDayCount = 0;
  config.hopperCapacityG = 0.0f;
  config.farmOffsetMinutes = kOfflineDefaultFarmOffsetMinutes;
  return config;
}

inline bool offlineParseTime(const char *text, uint8_t &hour, uint8_t &minute) {
  if (text == nullptr || strlen(text) != 5 || text[2] != ':') return false;
  for (int i = 0; i < 5; i++) {
    if (i == 2) continue;
    if (text[i] < '0' || text[i] > '9') return false;
  }
  const int h = (text[0] - '0') * 10 + (text[1] - '0');
  const int m = (text[3] - '0') * 10 + (text[4] - '0');
  if (h < 0 || h > 23 || m < 0 || m > 59) return false;
  hour = (uint8_t)h;
  minute = (uint8_t)m;
  return true;
}

inline bool offlineDateValid(int year, int month, int day) {
  if (year < kOfflineMinYear || year > kOfflineMaxYear) return false;
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= farmDaysInMonth(year, month);
}

inline uint32_t offlineDateKey(int year, int month, int day) {
  return (uint32_t)year * 10000UL + (uint32_t)month * 100UL + (uint32_t)day;
}

inline bool offlineDateKeyValid(uint32_t key) {
  const int year = (int)(key / 10000UL);
  const int month = (int)((key / 100UL) % 100UL);
  const int day = (int)(key % 100UL);
  return offlineDateValid(year, month, day);
}

// Accepts "YYYY-MM-DD" from the API and "YYYYMMDD" as a convenience.
inline bool offlineParseDateKey(const char *text, uint32_t &out) {
  if (text == nullptr) return false;
  int year = 0, month = 0, day = 0;
  if (strlen(text) == 10 && text[4] == '-' && text[7] == '-') {
    for (int i = 0; i < 10; i++) {
      if (i == 4 || i == 7) continue;
      if (text[i] < '0' || text[i] > '9') return false;
    }
    year = (text[0] - '0') * 1000 + (text[1] - '0') * 100 + (text[2] - '0') * 10 +
           (text[3] - '0');
    month = (text[5] - '0') * 10 + (text[6] - '0');
    day = (text[8] - '0') * 10 + (text[9] - '0');
  } else if (strlen(text) == 8) {
    for (int i = 0; i < 8; i++) {
      if (text[i] < '0' || text[i] > '9') return false;
    }
    year = (text[0] - '0') * 1000 + (text[1] - '0') * 100 + (text[2] - '0') * 10 +
           (text[3] - '0');
    month = (text[4] - '0') * 10 + (text[5] - '0');
    day = (text[6] - '0') * 10 + (text[7] - '0');
  } else {
    return false;
  }
  if (!offlineDateValid(year, month, day)) return false;
  out = offlineDateKey(year, month, day);
  return true;
}

inline void offlineFormatDateKey(uint32_t key, char *out, size_t size) {
  if (out == nullptr || size == 0) return;
  const int year = (int)(key / 10000UL);
  const int month = (int)((key / 100UL) % 100UL);
  const int day = (int)(key % 100UL);
  snprintf(out, size, "%04d-%02d-%02d", year, month, day);
}

inline bool offlineIsSamplingDay(const OfflineScheduleData &config, uint32_t dateKey) {
  if (dateKey == 0) return false;
  for (uint8_t i = 0; i < config.samplingDayCount && i < kOfflineMaxSamplingDays; i++) {
    if (config.samplingDays[i] == dateKey) return true;
  }
  return false;
}

// Scheduled feeding runs only with a valid clock, not paused, and not on a
// sampling day. This is the rule `handleSchedule()` applies every pass.
inline bool offlineScheduleRunnable(bool clockValid, bool paused, bool samplingDay) {
  return clockValid && !paused && !samplingDay;
}

// ---------------------------------------------------------------------------
// Offline schedule JSON (used by PUT/GET /api/schedule and LittleFS)
// ---------------------------------------------------------------------------
inline bool offlineFailSchedule(const char **error, const char *field) {
  if (error != nullptr) *error = field;
  return false;
}

inline void offlineSortTimes(OfflineScheduleData &config) {
  for (uint8_t i = 1; i < config.timeCount; i++) {
    const OfflineTimeSlot value = config.times[i];
    const int key = value.hour * 60 + value.minute;
    int j = (int)i - 1;
    while (j >= 0 && (config.times[j].hour * 60 + config.times[j].minute) > key) {
      config.times[j + 1] = config.times[j];
      j--;
    }
    config.times[j + 1] = value;
  }
}

inline void offlineSortSamplingDays(OfflineScheduleData &config) {
  for (uint8_t i = 1; i < config.samplingDayCount; i++) {
    const uint32_t value = config.samplingDays[i];
    int j = (int)i - 1;
    while (j >= 0 && config.samplingDays[j] > value) {
      config.samplingDays[j + 1] = config.samplingDays[j];
      j--;
    }
    config.samplingDays[j + 1] = value;
  }
}

/*
  Apply a PUT-style patch to `current`. All-or-nothing: a malformed field or
  invalid value leaves `out` untouched and returns false with `*error` naming
  the field. Absent fields keep their current value. `overrideActive` defaults
  to true for an API PUT and to the file's own `override` flag when restoring.
*/
inline bool parseOfflineScheduleJson(const JsonDocument &doc,
                                     const OfflineScheduleData &current,
                                     OfflineScheduleData &out,
                                     const char **error = nullptr,
                                     bool defaultOverride = true) {
  if (!doc.is<JsonObjectConst>()) return offlineFailSchedule(error, "body");
  JsonObjectConst object = doc.as<JsonObjectConst>();
  OfflineScheduleData next = current;
  next.overrideActive = defaultOverride;

  JsonVariantConst overrideValue = object["override"];
  if (!overrideValue.isNull()) {
    if (!overrideValue.is<bool>()) return offlineFailSchedule(error, "override");
    next.overrideActive = overrideValue.as<bool>();
  }

  JsonVariantConst pausedValue = object["paused"];
  if (!pausedValue.isNull()) {
    if (!pausedValue.is<bool>()) return offlineFailSchedule(error, "paused");
    next.paused = pausedValue.as<bool>();
  }

  JsonVariantConst timesValue = object["times"];
  if (!timesValue.isNull()) {
    if (!timesValue.is<JsonArrayConst>()) return offlineFailSchedule(error, "times");
    JsonArrayConst times = timesValue.as<JsonArrayConst>();
    if (times.size() > kOfflineMaxScheduleTimes) return offlineFailSchedule(error, "times");
    OfflineScheduleData parsedTimes = next;
    parsedTimes.timeCount = 0;
    for (JsonVariantConst item : times) {
      if (!item.is<const char *>()) return offlineFailSchedule(error, "times");
      uint8_t hour = 0, minute = 0;
      if (!offlineParseTime(item.as<const char *>(), hour, minute)) {
        return offlineFailSchedule(error, "times");
      }
      for (uint8_t i = 0; i < parsedTimes.timeCount; i++) {
        if (parsedTimes.times[i].hour == hour && parsedTimes.times[i].minute == minute) {
          return offlineFailSchedule(error, "times");
        }
      }
      parsedTimes.times[parsedTimes.timeCount].hour = hour;
      parsedTimes.times[parsedTimes.timeCount].minute = minute;
      parsedTimes.timeCount++;
    }
    offlineSortTimes(parsedTimes);
    next = parsedTimes;
  }

  JsonVariantConst gramsValue = object["grams_per_feeding"];
  if (!gramsValue.isNull()) {
    if (!gramsValue.is<float>()) return offlineFailSchedule(error, "grams_per_feeding");
    const float grams = gramsValue.as<float>();
    if (!isfinite(grams) || grams < 1.0f || grams > kOfflineMaxGramsPerRequest + 0.0001f) {
      return offlineFailSchedule(error, "grams_per_feeding");
    }
    next.gramsPerFeeding = grams;
  }

  JsonVariantConst samplingValue = object["sampling_days"];
  if (!samplingValue.isNull()) {
    if (!samplingValue.is<JsonArrayConst>()) {
      return offlineFailSchedule(error, "sampling_days");
    }
    JsonArrayConst days = samplingValue.as<JsonArrayConst>();
    if (days.size() > kOfflineMaxSamplingDays) {
      return offlineFailSchedule(error, "sampling_days");
    }
    OfflineScheduleData parsedDays = next;
    parsedDays.samplingDayCount = 0;
    for (JsonVariantConst item : days) {
      if (!item.is<const char *>()) return offlineFailSchedule(error, "sampling_days");
      uint32_t key = 0;
      if (!offlineParseDateKey(item.as<const char *>(), key)) {
        return offlineFailSchedule(error, "sampling_days");
      }
      bool duplicate = false;
      for (uint8_t i = 0; i < parsedDays.samplingDayCount; i++) {
        if (parsedDays.samplingDays[i] == key) {
          duplicate = true;
          break;
        }
      }
      if (duplicate) continue;
      parsedDays.samplingDays[parsedDays.samplingDayCount++] = key;
    }
    offlineSortSamplingDays(parsedDays);
    next = parsedDays;
  }

  JsonVariantConst capacityValue = object["hopper_capacity_g"];
  if (!capacityValue.isUnbound()) {
    if (capacityValue.isNull()) {
      // Explicit null clears the optional hopper capacity.
      next.hopperCapacityG = 0.0f;
    } else if (capacityValue.is<float>()) {
      const float capacity = capacityValue.as<float>();
      if (!isfinite(capacity) || capacity < 0.0f ||
          capacity > kOfflineMaxHopperCapacityG + 0.0001f) {
        return offlineFailSchedule(error, "hopper_capacity_g");
      }
      next.hopperCapacityG = capacity;
    } else {
      return offlineFailSchedule(error, "hopper_capacity_g");
    }
  }

  JsonVariantConst offsetValue = object["farm_offset_minutes"];
  if (!offsetValue.isNull()) {
    if (!offsetValue.is<int>()) return offlineFailSchedule(error, "farm_offset_minutes");
    const int offset = offsetValue.as<int>();
    if (offset < -720 || offset > 840) {
      return offlineFailSchedule(error, "farm_offset_minutes");
    }
    next.farmOffsetMinutes = offset;
  }

  if (next.timeCount == 0 && !next.paused) {
    return offlineFailSchedule(error, "times");
  }
  if (!isfinite(next.gramsPerFeeding) || next.gramsPerFeeding < 1.0f ||
      next.gramsPerFeeding > kOfflineMaxGramsPerRequest + 0.0001f) {
    return offlineFailSchedule(error, "grams_per_feeding");
  }
  if (!isfinite(next.hopperCapacityG) || next.hopperCapacityG < 0.0f ||
      next.hopperCapacityG > kOfflineMaxHopperCapacityG + 0.0001f) {
    return offlineFailSchedule(error, "hopper_capacity_g");
  }
  if (next.farmOffsetMinutes < -720 || next.farmOffsetMinutes > 840) {
    return offlineFailSchedule(error, "farm_offset_minutes");
  }
  out = next;
  return true;
}

inline void writeOfflineScheduleJson(const OfflineScheduleData &config, JsonObject object) {
  object["version"] = 1;
  object["override"] = config.overrideActive;
  object["paused"] = config.paused;
  JsonArray times = object["times"].to<JsonArray>();
  for (uint8_t i = 0; i < config.timeCount && i < kOfflineMaxScheduleTimes; i++) {
    char text[8];
    snprintf(text, sizeof(text), "%02u:%02u", (unsigned)config.times[i].hour,
             (unsigned)config.times[i].minute);
    times.add(text);
  }
  object["grams_per_feeding"] = config.gramsPerFeeding;
  JsonArray sampling = object["sampling_days"].to<JsonArray>();
  for (uint8_t i = 0; i < config.samplingDayCount && i < kOfflineMaxSamplingDays; i++) {
    char text[12];
    offlineFormatDateKey(config.samplingDays[i], text, sizeof(text));
    sampling.add(text);
  }
  object["hopper_capacity_g"] = config.hopperCapacityG;
  object["farm_offset_minutes"] = config.farmOffsetMinutes;
}

// ---------------------------------------------------------------------------
// Device key and CORS helpers
// ---------------------------------------------------------------------------
// Generated key shape: 32 hex characters (128 bits from esp_random()).
inline bool offlineKeyFormatValid(const char *key) {
  if (key == nullptr || strlen(key) != 32) return false;
  for (int i = 0; i < 32; i++) {
    const char c = key[i];
    const bool digit = c >= '0' && c <= '9';
    const bool lower = c >= 'a' && c <= 'f';
    const bool upper = c >= 'A' && c <= 'F';
    if (!digit && !lower && !upper) return false;
  }
  return true;
}

// Length-checked, constant-time compare for the device key header.
inline bool offlineKeyEquals(const char *provided, const char *expected) {
  if (provided == nullptr || expected == nullptr) return false;
  const size_t expectedLength = strlen(expected);
  if (expectedLength == 0 || strlen(provided) != expectedLength) return false;
  uint8_t diff = 0;
  for (size_t i = 0; i < expectedLength; i++) {
    diff |= (uint8_t)(provided[i] ^ expected[i]);
  }
  return diff == 0;
}

// Plan B laptop runs Device mode locally at http://localhost (any port).
// Capacitor uses native HTTP, so only localhost / loopback origins are allowed.
inline bool offlineLocalhostOrigin(const char *origin) {
  if (origin == nullptr) return false;
  const char *const prefixes[] = { "http://localhost", "http://127.0.0.1" };
  for (size_t p = 0; p < sizeof(prefixes) / sizeof(prefixes[0]); p++) {
    const size_t length = strlen(prefixes[p]);
    if (strncmp(origin, prefixes[p], length) != 0) continue;
    const char *rest = origin + length;
    if (*rest == '\0') return true;
    if (*rest != ':') return false;
    if (rest[1] == '\0') return false;
    for (const char *c = rest + 1; *c != '\0'; c++) {
      if (*c < '0' || *c > '9') return false;
    }
    return true;
  }
  return false;
}

}  // namespace fw
