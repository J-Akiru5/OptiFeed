/*
  Configurable feeding schedule contract (schema v2).

  The server compiles the user's schedules into one versioned payload:
  multiple enabled schedules, arbitrary per-meal gram allocations, optional
  weekday restrictions and the approved per-feed dispensing rate. This header
  is the pure validator/state for that payload. It is Arduino-free apart from
  ArduinoJson so the host tests exercise the same code the ESP32 runs.

  Safety rules:
  - invalid, oversized, malformed or unknown-version payloads are rejected as
    a whole; the caller keeps its last valid configuration;
  - a paused payload is valid only with an empty schedule list and never falls
    back to a legacy/default schedule;
  - allocations carry a precompiled duration, validated here and enforced
    again by the runtime DispenseGate before the relay closes.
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

static const int kScheduleSchemaVersion = 2;

// Explicit device envelope. These are implementation/sanity limits, not
// operator policy or feeding caps: the server rejects configurations above
// them with a readable reason instead of truncating. The gram/relay sanity
// bounds mirror the widened `config.h` envelopes; the effective daily and
// hourly caps, minimum gap and motor floor are enforced by deviceConfig and
// DispenseGate at runtime.
static const uint8_t kMaxSchedules = 8;
static const uint8_t kMaxAllocationsPerSchedule = 24;
static const uint8_t kMaxTotalAllocations = 48;
static const uint8_t kScheduleIdMaxLen = 47;
static const float kScheduleMinRateGps = 0.5f;
static const float kScheduleMaxRateGps = 50.0f;
static const float kScheduleHardMaxGramsPerDay = 50000.0f;
static const float kScheduleHardMaxGramsPerDose = 50000.0f;
// 50,000 g at the slowest supported rate (0.5 g/s) is 100,000,000 ms. This is
// the protocol sanity ceiling; the effective relay-time limit comes from the
// device config (0 = unlimited).
static const uint32_t kScheduleHardMaxDispenseMs = 100000000UL;
static const int kScheduleChecksumLength = 64;

enum class ScheduleParseStatus : uint8_t {
  OK = 0,
  MISSING,
  MALFORMED,
  OUT_OF_RANGE,
  UNSUPPORTED,
};

inline const char *scheduleParseStatusName(ScheduleParseStatus status) {
  switch (status) {
    case ScheduleParseStatus::OK: return "ok";
    case ScheduleParseStatus::MISSING: return "missing";
    case ScheduleParseStatus::MALFORMED: return "malformed";
    case ScheduleParseStatus::OUT_OF_RANGE: return "out_of_range";
    case ScheduleParseStatus::UNSUPPORTED: return "unsupported";
    default: return "unknown";
  }
}

struct ScheduleAllocation {
  uint8_t hour;
  uint8_t minute;
  float grams;
  uint32_t durationMs;
  bool firedToday;
};

struct DeviceSchedule {
  char id[kScheduleIdMaxLen + 1];
  char feedProfileId[kScheduleIdMaxLen + 1];
  char calibrationRunId[kScheduleIdMaxLen + 1];
  uint8_t daysOfWeek;  // bit 0 = Monday ... bit 6 = Sunday
  float gramsPerSecond;
  float dailyFeedG;
  uint8_t allocationStartIndex;
  uint8_t allocationCount;
  ScheduleAllocation allocations[kMaxAllocationsPerSchedule];
};

struct ScheduleConfig {
  bool active;   // a v2 schedule payload (or a safe paused marker) is in force
  bool paused;
  uint32_t rev;
  char checksum[kScheduleChecksumLength + 1];
  uint8_t scheduleCount;
  uint8_t totalAllocations;
  DeviceSchedule schedules[kMaxSchedules];
};

inline ScheduleConfig emptyScheduleConfig() {
  ScheduleConfig config;
  memset(&config, 0, sizeof(config));
  return config;
}

inline ScheduleConfig pausedScheduleConfig() {
  ScheduleConfig config = emptyScheduleConfig();
  config.active = true;
  config.paused = true;
  return config;
}

inline bool scheduleParseStatusOk(ScheduleParseStatus status) {
  return status == ScheduleParseStatus::OK;
}

inline bool scheduleTimeValid(const char *text, uint8_t &hour, uint8_t &minute) {
  if (text == nullptr || strlen(text) != 5) return false;
  if (text[2] != ':') return false;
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

inline bool scheduleStringField(JsonVariantConst value, char *out, size_t outSize,
                                bool required, bool &present) {
  present = false;
  if (value.isNull()) {
    if (required) return false;
    if (out != nullptr && outSize > 0) out[0] = '\0';
    return true;
  }
  if (!value.is<const char *>()) return false;
  const char *text = value.as<const char *>();
  if (text == nullptr) return false;
  const size_t length = strlen(text);
  if (required && length == 0) return false;
  if (length > outSize - 1) return false;
  present = true;
  if (out != nullptr && outSize > 0) {
    memcpy(out, text, length + 1);
  }
  return true;
}

inline bool scheduleIsHex64(const char *text) {
  if (text == nullptr || strlen(text) != (size_t)kScheduleChecksumLength) return false;
  for (int i = 0; i < kScheduleChecksumLength; i++) {
    const char c = text[i];
    const bool digit = c >= '0' && c <= '9';
    const bool lower = c >= 'a' && c <= 'f';
    const bool upper = c >= 'A' && c <= 'F';
    if (!digit && !lower && !upper) return false;
  }
  return true;
}

inline ScheduleParseStatus rejectSchedule(const char **rejected, const char *field,
                                          ScheduleParseStatus status) {
  if (rejected != nullptr) *rejected = field;
  return status;
}

/*
  Parse one `config` object carrying schema v2. `expectedRev` and
  `expectedChecksum` are the top-level values from the response (or the NVS
  copy) and must match the object; the parser never clamps or fills defaults
  for missing required fields.
*/
inline ScheduleParseStatus parseScheduleObject(JsonVariantConst configValue,
                                               uint32_t expectedRev,
                                               const char *expectedChecksum,
                                               ScheduleConfig &out,
                                               const char **rejected = nullptr) {
  if (!configValue.is<JsonObjectConst>()) {
    return rejectSchedule(rejected, "config", ScheduleParseStatus::MALFORMED);
  }
  JsonObjectConst config = configValue.as<JsonObjectConst>();

  JsonVariantConst versionValue = config["version"];
  if (versionValue.isNull() || !versionValue.is<int>()) {
    return rejectSchedule(rejected, "version", ScheduleParseStatus::MALFORMED);
  }
  if (versionValue.as<int>() != 2) {
    return rejectSchedule(rejected, "version", ScheduleParseStatus::UNSUPPORTED);
  }

  JsonVariantConst schemaValue = config["schema_version"];
  if (schemaValue.isNull() || !schemaValue.is<int>()) {
    return rejectSchedule(rejected, "schema_version", ScheduleParseStatus::MALFORMED);
  }
  if (schemaValue.as<int>() != kScheduleSchemaVersion) {
    return rejectSchedule(rejected, "schema_version", ScheduleParseStatus::UNSUPPORTED);
  }

  JsonVariantConst revValue = config["rev"];
  if (revValue.isNull() || !revValue.is<uint32_t>()) {
    return rejectSchedule(rejected, "rev", ScheduleParseStatus::MALFORMED);
  }
  const uint32_t rev = revValue.as<uint32_t>();
  if (rev != expectedRev) {
    return rejectSchedule(rejected, "rev", ScheduleParseStatus::OUT_OF_RANGE);
  }

  if (!scheduleIsHex64(expectedChecksum)) {
    return rejectSchedule(rejected, "config_checksum", ScheduleParseStatus::MALFORMED);
  }

  JsonVariantConst pausedValue = config["paused"];
  if (pausedValue.isNull() || !pausedValue.is<bool>()) {
    return rejectSchedule(rejected, "paused", ScheduleParseStatus::MALFORMED);
  }
  const bool paused = pausedValue.as<bool>();

  JsonVariantConst schedulesValue = config["schedules"];
  if (schedulesValue.isNull() || !schedulesValue.is<JsonArrayConst>()) {
    return rejectSchedule(rejected, "schedules", ScheduleParseStatus::MALFORMED);
  }
  JsonArrayConst schedules = schedulesValue.as<JsonArrayConst>();
  if (paused) {
    if (schedules.size() != 0) {
      return rejectSchedule(rejected, "schedules", ScheduleParseStatus::OUT_OF_RANGE);
    }
    out = emptyScheduleConfig();
    out.active = true;
    out.paused = true;
    out.rev = rev;
    memcpy(out.checksum, expectedChecksum, kScheduleChecksumLength + 1);
    return ScheduleParseStatus::OK;
  }

  const size_t scheduleCount = schedules.size();
  if (scheduleCount == 0 || scheduleCount > kMaxSchedules) {
    return rejectSchedule(rejected, "schedules", ScheduleParseStatus::OUT_OF_RANGE);
  }

  ScheduleConfig candidate = emptyScheduleConfig();
  candidate.active = true;
  candidate.paused = false;
  candidate.rev = rev;
  memcpy(candidate.checksum, expectedChecksum, kScheduleChecksumLength + 1);

  uint8_t totalAllocations = 0;
  float totalDailyGrams = 0.0f;

  for (JsonVariantConst scheduleValue : schedules) {
    if (!scheduleValue.is<JsonObjectConst>()) {
      return rejectSchedule(rejected, "schedules", ScheduleParseStatus::MALFORMED);
    }
    JsonObjectConst schedule = scheduleValue.as<JsonObjectConst>();
    DeviceSchedule parsed;
    memset(&parsed, 0, sizeof(parsed));

    JsonVariantConst enabledValue = schedule["enabled"];
    if (enabledValue.isNull() || !enabledValue.is<bool>() || !enabledValue.as<bool>()) {
      return rejectSchedule(rejected, "enabled", ScheduleParseStatus::MALFORMED);
    }

    bool present = false;
    if (!scheduleStringField(schedule["id"], parsed.id, sizeof(parsed.id), true, present) ||
        !present) {
      return rejectSchedule(rejected, "id", ScheduleParseStatus::MALFORMED);
    }
    // Schedule ids carry the execution key, so duplicates or unsafe separators
    // could collide two doses. Reject them at configuration time.
    for (uint8_t existing = 0; existing < candidate.scheduleCount; existing++) {
      if (strcmp(candidate.schedules[existing].id, parsed.id) == 0) {
        return rejectSchedule(rejected, "id", ScheduleParseStatus::OUT_OF_RANGE);
      }
    }
    if (strchr(parsed.id, ':') != nullptr || strchr(parsed.id, ' ') != nullptr) {
      return rejectSchedule(rejected, "id", ScheduleParseStatus::MALFORMED);
    }

    if (!scheduleStringField(schedule["feedProfileId"], parsed.feedProfileId,
                             sizeof(parsed.feedProfileId), true, present) ||
        !present) {
      return rejectSchedule(rejected, "feedProfileId", ScheduleParseStatus::MALFORMED);
    }
    if (!scheduleStringField(schedule["calibrationRunId"], parsed.calibrationRunId,
                             sizeof(parsed.calibrationRunId), false, present)) {
      return rejectSchedule(rejected, "calibrationRunId", ScheduleParseStatus::MALFORMED);
    }

    JsonVariantConst modeValue = schedule["allocationMode"];
    if (modeValue.isNull() || !modeValue.is<const char *>()) {
      return rejectSchedule(rejected, "allocationMode", ScheduleParseStatus::MALFORMED);
    }
    const char *mode = modeValue.as<const char *>();
    if (strcmp(mode, "equal") != 0 && strcmp(mode, "custom") != 0) {
      return rejectSchedule(rejected, "allocationMode", ScheduleParseStatus::MALFORMED);
    }

    JsonVariantConst ratePctValue = schedule["feedingRatePct"];
    if (ratePctValue.isNull() || !ratePctValue.is<float>()) {
      return rejectSchedule(rejected, "feedingRatePct", ScheduleParseStatus::MALFORMED);
    }
    const float ratePct = ratePctValue.as<float>();
    if (!isfinite(ratePct) || !(ratePct > 0.0f && ratePct <= 100.0f)) {
      return rejectSchedule(rejected, "feedingRatePct", ScheduleParseStatus::OUT_OF_RANGE);
    }

    JsonVariantConst daysValue = schedule["daysOfWeek"];
    if (daysValue.isNull() || !daysValue.is<int>()) {
      return rejectSchedule(rejected, "daysOfWeek", ScheduleParseStatus::MALFORMED);
    }
    const int days = daysValue.as<int>();
    if (days < 1 || days > 127) {
      return rejectSchedule(rejected, "daysOfWeek", ScheduleParseStatus::OUT_OF_RANGE);
    }
    parsed.daysOfWeek = (uint8_t)days;

    JsonVariantConst rateValue = schedule["gramsPerSecond"];
    if (rateValue.isNull() || !rateValue.is<float>()) {
      return rejectSchedule(rejected, "gramsPerSecond", ScheduleParseStatus::MALFORMED);
    }
    const float gramsPerSecond = rateValue.as<float>();
    if (!isfinite(gramsPerSecond) || gramsPerSecond < kScheduleMinRateGps ||
        gramsPerSecond > kScheduleMaxRateGps) {
      return rejectSchedule(rejected, "gramsPerSecond", ScheduleParseStatus::OUT_OF_RANGE);
    }
    parsed.gramsPerSecond = gramsPerSecond;

    JsonVariantConst dailyValue = schedule["dailyFeedG"];
    if (dailyValue.isNull() || !dailyValue.is<float>()) {
      return rejectSchedule(rejected, "dailyFeedG", ScheduleParseStatus::MALFORMED);
    }
    const float declaredDailyG = dailyValue.as<float>();
    if (!isfinite(declaredDailyG) || !(declaredDailyG > 0.0f) ||
        declaredDailyG > kScheduleHardMaxGramsPerDay) {
      return rejectSchedule(rejected, "dailyFeedG", ScheduleParseStatus::OUT_OF_RANGE);
    }

    JsonVariantConst allocationsValue = schedule["allocations"];
    if (allocationsValue.isNull() || !allocationsValue.is<JsonArrayConst>()) {
      return rejectSchedule(rejected, "allocations", ScheduleParseStatus::MALFORMED);
    }
    JsonArrayConst allocations = allocationsValue.as<JsonArrayConst>();
    const size_t allocationCount = allocations.size();
    if (allocationCount == 0 || allocationCount > kMaxAllocationsPerSchedule) {
      return rejectSchedule(rejected, "allocations", ScheduleParseStatus::OUT_OF_RANGE);
    }

    parsed.allocationStartIndex = totalAllocations;
    parsed.allocationCount = (uint8_t)allocationCount;
    float scheduleGrams = 0.0f;
    for (size_t i = 0; i < allocationCount; i++) {
      JsonVariantConst allocationValue = allocations[i];
      if (!allocationValue.is<JsonObjectConst>()) {
        return rejectSchedule(rejected, "allocations", ScheduleParseStatus::MALFORMED);
      }
      JsonObjectConst allocation = allocationValue.as<JsonObjectConst>();
      ScheduleAllocation parsedAllocation;
      memset(&parsedAllocation, 0, sizeof(parsedAllocation));

      JsonVariantConst timeValue = allocation["timeLocal"];
      if (timeValue.isNull() || !timeValue.is<const char *>()) {
        return rejectSchedule(rejected, "timeLocal", ScheduleParseStatus::MALFORMED);
      }
      if (!scheduleTimeValid(timeValue.as<const char *>(), parsedAllocation.hour,
                             parsedAllocation.minute)) {
        return rejectSchedule(rejected, "timeLocal", ScheduleParseStatus::MALFORMED);
      }
      for (uint8_t previous = 0; previous < (uint8_t)i; previous++) {
        if (parsed.allocations[previous].hour == parsedAllocation.hour &&
            parsed.allocations[previous].minute == parsedAllocation.minute) {
          return rejectSchedule(rejected, "timeLocal", ScheduleParseStatus::OUT_OF_RANGE);
        }
      }

      JsonVariantConst gramsValue = allocation["grams"];
      if (gramsValue.isNull() || !gramsValue.is<float>()) {
        return rejectSchedule(rejected, "grams", ScheduleParseStatus::MALFORMED);
      }
      const float grams = gramsValue.as<float>();
      if (!isfinite(grams) || !(grams > 0.0f) || grams > kScheduleHardMaxGramsPerDose) {
        return rejectSchedule(rejected, "grams", ScheduleParseStatus::OUT_OF_RANGE);
      }

      JsonVariantConst durationValue = allocation["durationMs"];
      if (durationValue.isNull() || !durationValue.is<uint32_t>()) {
        return rejectSchedule(rejected, "durationMs", ScheduleParseStatus::MALFORMED);
      }
      const uint32_t durationMs = durationValue.as<uint32_t>();
      if (durationMs == 0 || durationMs > kScheduleHardMaxDispenseMs) {
        return rejectSchedule(rejected, "durationMs", ScheduleParseStatus::OUT_OF_RANGE);
      }
      // A precompiled duration must agree with grams / per-feed rate. Without
      // this check a malicious/buggy payload could run the relay for minutes
      // while reporting a tiny gram amount (feeding/daily-cap bypass).
      const float expectedMs = (grams / gramsPerSecond) * 1000.0f;
      if (!isfinite(expectedMs) || fabsf((float)durationMs - expectedMs) > 2.0f) {
        return rejectSchedule(rejected, "durationMs", ScheduleParseStatus::OUT_OF_RANGE);
      }

      parsedAllocation.grams = grams;
      parsedAllocation.durationMs = durationMs;
      parsedAllocation.firedToday = false;
      parsed.allocations[i] = parsedAllocation;
      scheduleGrams += grams;
      totalDailyGrams += grams;
      totalAllocations++;
      if (totalAllocations > kMaxTotalAllocations) {
        return rejectSchedule(rejected, "allocations", ScheduleParseStatus::OUT_OF_RANGE);
      }
      if (totalDailyGrams > kScheduleHardMaxGramsPerDay + 0.001f) {
        return rejectSchedule(rejected, "dailyFeedG", ScheduleParseStatus::OUT_OF_RANGE);
      }
    }

    // The declared total is part of the signed server payload; a mismatch means
    // the object is inconsistent, so reject rather than trust one half of it.
    if (fabsf(scheduleGrams - declaredDailyG) > 0.05f) {
      return rejectSchedule(rejected, "dailyFeedG", ScheduleParseStatus::OUT_OF_RANGE);
    }
    parsed.dailyFeedG = scheduleGrams;
    candidate.schedules[candidate.scheduleCount] = parsed;
    candidate.scheduleCount++;
  }

  candidate.totalAllocations = totalAllocations;
  out = candidate;
  return ScheduleParseStatus::OK;
}

/*
  Read the schedule-sync response envelope. `config` objects with version != 2
  are reported as UNSUPPORTED; callers treat MISSING as "legacy flat contract"
  and any error as "keep the last valid configuration".
*/
inline ScheduleParseStatus readScheduleResponse(const JsonDocument &doc, ScheduleConfig &out,
                                                const char **rejected = nullptr) {
  JsonVariantConst configValue = doc["config"];
  if (configValue.isNull()) {
    return rejectSchedule(rejected, "config", ScheduleParseStatus::MISSING);
  }
  if (!configValue.is<JsonObjectConst>()) {
    return rejectSchedule(rejected, "config", ScheduleParseStatus::MALFORMED);
  }
  JsonObjectConst config = configValue.as<JsonObjectConst>();
  JsonVariantConst versionValue = config["version"];
  if (versionValue.isNull() || !versionValue.is<int>()) {
    return rejectSchedule(rejected, "version", ScheduleParseStatus::MALFORMED);
  }
  if (versionValue.as<int>() != 2) {
    return rejectSchedule(rejected, "version", ScheduleParseStatus::UNSUPPORTED);
  }

  JsonVariantConst requiresValue = doc["requires_v2"];
  if (requiresValue.isNull() || !requiresValue.is<bool>() || !requiresValue.as<bool>()) {
    return rejectSchedule(rejected, "requires_v2", ScheduleParseStatus::MALFORMED);
  }
  JsonVariantConst schemaValue = doc["schema_version"];
  if (schemaValue.isNull() || !schemaValue.is<int>()) {
    return rejectSchedule(rejected, "schema_version", ScheduleParseStatus::MALFORMED);
  }
  if (schemaValue.as<int>() != kScheduleSchemaVersion) {
    return rejectSchedule(rejected, "schema_version", ScheduleParseStatus::UNSUPPORTED);
  }
  JsonVariantConst revValue = doc["config_rev"];
  if (revValue.isNull() || !revValue.is<uint32_t>()) {
    return rejectSchedule(rejected, "config_rev", ScheduleParseStatus::MALFORMED);
  }
  JsonVariantConst checksumValue = doc["config_checksum"];
  if (checksumValue.isNull() || !checksumValue.is<const char *>()) {
    return rejectSchedule(rejected, "config_checksum", ScheduleParseStatus::MALFORMED);
  }
  const char *checksum = checksumValue.as<const char *>();
  if (!scheduleIsHex64(checksum)) {
    return rejectSchedule(rejected, "config_checksum", ScheduleParseStatus::MALFORMED);
  }

  JsonVariantConst configPausedValue = config["paused"];
  if (configPausedValue.isNull() || !configPausedValue.is<bool>()) {
    return rejectSchedule(rejected, "paused", ScheduleParseStatus::MALFORMED);
  }
  JsonVariantConst topPausedValue = doc["paused"];
  if (!topPausedValue.isNull()) {
    if (!topPausedValue.is<bool>() ||
        topPausedValue.as<bool>() != configPausedValue.as<bool>()) {
      return rejectSchedule(rejected, "paused", ScheduleParseStatus::OUT_OF_RANGE);
    }
  }

  return parseScheduleObject(config, revValue.as<uint32_t>(), checksum, out, rejected);
}

// Restore the NVS-cached payload. The serialized document is the `config`
// object itself, paired with the persisted revision/checksum.
inline ScheduleParseStatus restoreScheduleConfig(const JsonDocument &doc, uint32_t rev,
                                                 const char *checksum, ScheduleConfig &out,
                                                 const char **rejected = nullptr) {
  if (!doc.is<JsonObjectConst>()) {
    return rejectSchedule(rejected, "config", ScheduleParseStatus::MALFORMED);
  }
  return parseScheduleObject(doc.as<JsonObjectConst>(), rev, checksum, out, rejected);
}

// 0 = Sunday .. 6 = Saturday. Sakamoto's formula; valid for Gregorian dates.
inline int scheduleWeekdaySunday0(int year, int month, int day) {
  static const int offsets[12] = {0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4};
  if (month < 1 || month > 12 || day < 1) return 0;
  if (month < 3) year -= 1;
  int value = year + year / 4 - year / 100 + year / 400 + offsets[month - 1] + day;
  value %= 7;
  if (value < 0) value += 7;
  return value;
}

// Schedule bit 0 is Monday, the same ordering the web schema documents.
inline bool scheduleDayAllowed(uint8_t daysOfWeek, const FarmLocalTime &local) {
  const int sunday0 = scheduleWeekdaySunday0(local.year, local.month, local.day);
  const int monday0 = (sunday0 + 6) % 7;
  return (daysOfWeek & (uint8_t)(1U << monday0)) != 0;
}

// Returns the due allocation index inside `schedule`, or -1 when none is due.
inline int scheduleDueAllocation(const DeviceSchedule &schedule, const FarmLocalTime &local) {
  if (!scheduleDayAllowed(schedule.daysOfWeek, local)) return -1;
  for (uint8_t i = 0; i < schedule.allocationCount; i++) {
    const ScheduleAllocation &allocation = schedule.allocations[i];
    if (allocation.firedToday) continue;
    if (allocation.hour * 60 + allocation.minute == local.minuteOfDay) return (int)i;
  }
  return -1;
}

// Deterministic execution key: <device>:<schedule>:<YYYYMMDD>:<HH:mm>. The
// server stores it as a unique key, so a duplicate dispatch (reboot, retry)
// cannot create two feed events for the same slot.
inline bool buildExecutionKey(const char *deviceId, const DeviceSchedule &schedule,
                              const FarmLocalTime &local, uint8_t hour, uint8_t minute,
                              char *out, size_t outSize) {
  if (deviceId == nullptr || out == nullptr || outSize == 0) return false;
  const int written = snprintf(out, outSize, "%s:%s:%04d%02d%02d:%02u:%02u", deviceId,
                               schedule.id, local.year, local.month, local.day, (unsigned)hour,
                               (unsigned)minute);
  return written > 0 && (size_t)written < outSize;
}

inline uint64_t scheduleFiredMask(const ScheduleConfig &config) {
  uint64_t mask = 0;
  for (uint8_t s = 0; s < config.scheduleCount; s++) {
    const DeviceSchedule &schedule = config.schedules[s];
    for (uint8_t a = 0; a < schedule.allocationCount; a++) {
      if (!schedule.allocations[a].firedToday) continue;
      const uint8_t index = (uint8_t)(schedule.allocationStartIndex + a);
      if (index < 64) mask |= (1ULL << index);
    }
  }
  return mask;
}

inline void scheduleRestoreFiredMask(ScheduleConfig &config, uint64_t mask) {
  for (uint8_t s = 0; s < config.scheduleCount; s++) {
    DeviceSchedule &schedule = config.schedules[s];
    for (uint8_t a = 0; a < schedule.allocationCount; a++) {
      const uint8_t index = (uint8_t)(schedule.allocationStartIndex + a);
      schedule.allocations[a].firedToday =
          index < 64 && (mask & (1ULL << index)) != 0;
    }
  }
}

}  // namespace fw
