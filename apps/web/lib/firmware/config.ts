/**
 * Firmware 1.7.0 dashboard-driven configuration (I-100).
 *
 * One versioned `config` object rides the existing 5-second feed-command poll
 * response. The firmware validates every field against its own copy of this
 * envelope (`firmware/firmware-main/config.h`) and keeps its last-good copy in
 * NVS when anything is missing, malformed or out of range.
 *
 * This module is deliberately pure (no Prisma, no zod) so both server code and
 * the superadmin form can import the same field table. The reader that loads
 * the stored values lives in `lib/settings/firmware-gates.ts`; the writer is a
 * platform action in `lib/actions/platform/settings.ts`.
 *
 * Envelope rules (also enforced in the firmware):
 * - `min`/`max` per field is the outer bound a dashboard value can never leave;
 * - the daily ceiling (`max_grams_per_day`, 0 = unlimited) is the only gram cap
 *   (E38/#1049), and `max_dispenses_per_hour` 0 is unlimited hourly dispenses;
 * - there is no per-dose cap: `max_grams_per_dose` is derived by the firmware as
 *   `min(max_grams_per_day, max_dispense_ms / 1000 * grams_per_second)`;
 * - `max_dispense_ms` is configurable up to the 1-hour safety envelope, and
 *   `min_dispense_gap_s` down to the 1-second floor (#1049);
 * - `motor_min_pulse_ms` is the floor (issue #661): the shortest relay on-time
 *   the auger reliably turns. The firmware refuses a dose whose computed
 *   on-time is shorter with `dose_below_min_pulse` instead of energizing the
 *   relay for a pulse that cannot move the auger.
 *
 * `FIRMWARE_FIELDS` must stay in lockstep with `FW_CONFIG_FIELDS` in
 * `firmware/firmware-main/config.h`; `firmware-config-contract.test.ts` parses
 * the header and fails on any drift.
 */

import {
	DEFAULT_DEVICE_MAX_DISPENSE_MS,
	DEFAULT_MAX_DISPENSES_PER_HOUR,
	DEFAULT_MIN_DISPENSE_GAP_S,
	DEFAULT_MOTOR_MIN_PULSE_MS,
	MAX_DISPENSE_MS,
	MAX_DISPENSE_MS_MIN,
	MAX_DISPENSES_PER_HOUR_MAX,
	MAX_FEED_GRAMS_PER_DAY_PER_DEVICE,
	MIN_DISPENSE_GAP_S_MAX,
	MIN_DISPENSE_GAP_S_MIN,
	MOTOR_MIN_PULSE_MS_MAX,
	MOTOR_MIN_PULSE_MS_MIN,
} from "@/lib/limits-core";

export const FIRMWARE_CONFIG_VERSION = 1;

/** `PlatformSetting` key holding the dashboard-editable values. */
export const FIRMWARE_GATES_SETTING_KEY = "firmware.gates";

export type FirmwareFieldGroup = "gate" | "runtime" | "device" | "diagnostic";

export interface FirmwareFieldSpec {
	/** Stable id used by the form and the stored JSON key (snake_case). */
	id: string;
	/** JSON key the firmware reads. */
	key: string;
	/** Absolute envelope: the firmware refuses anything outside it. */
	min: number;
	max: number;
	/** Whole numbers only (the firmware rejects a fractional value). */
	integer: boolean;
	/** Compile-time value; an untouched setting changes no behaviour. */
	defaultValue: number;
	group: FirmwareFieldGroup;
	/** True when the superadmin config centre exposes an input for it. */
	editable: boolean;
	/**
	 * Which dashboard surface owns the input (issues #659, #660).
	 *
	 * `editable` stays the superadmin gate-form flag.
	 *
	 * - `ota` marks the ten rollout-policy keys, so the feed-safety form does not
	 *   grow ten unrelated inputs and the OTA writer can enforce its own
	 *   cross-field window rule rather than the gate writer's envelope-only
	 *   check.
	 * - `hopper_filter` marks the hopper filter tuning, which is *per device*
	 *   (`EnergyDevice.hopper*` columns) rather than a platform setting: a noisy
	 *   or bouncing ultrasonic sensor is a property of one installation, so the
	 *   device settings page owns it and the value rides the poll response's
	 *   `config` object.
	 */
	surface?: "ota" | "hopper_filter";
}

/**
 * The field table. Order matters only for readability and for the generated
 * config revision (which hashes the object in insertion order).
 */
export const FIRMWARE_FIELDS: readonly FirmwareFieldSpec[] = [
	// Feed safety gates - editable in Superadmin -> Settings -> Feed safety gates.
	{
		id: "min_dispense_gap_s",
		key: "min_dispense_gap_s",
		min: MIN_DISPENSE_GAP_S_MIN,
		max: MIN_DISPENSE_GAP_S_MAX,
		integer: true,
		defaultValue: DEFAULT_MIN_DISPENSE_GAP_S,
		group: "gate",
		editable: true,
	},
	{
		// #1049: 0 means unlimited dispenses per hour; 1..60 is the finite range.
		id: "max_dispenses_per_hour",
		key: "max_dispenses_per_hour",
		min: 0,
		max: MAX_DISPENSES_PER_HOUR_MAX,
		integer: true,
		defaultValue: DEFAULT_MAX_DISPENSES_PER_HOUR,
		group: "gate",
		editable: true,
	},
	{
		// #1049: 0 means unlimited/no daily limit; the max is the configurable envelope.
		id: "max_grams_per_day",
		key: "max_grams_per_day",
		min: 0,
		max: MAX_FEED_GRAMS_PER_DAY_PER_DEVICE,
		integer: false,
		defaultValue: 5000,
		group: "device",
		editable: false,
	},
	{
		id: "max_dispense_ms",
		key: "max_dispense_ms",
		min: MAX_DISPENSE_MS_MIN,
		max: MAX_DISPENSE_MS,
		integer: true,
		defaultValue: DEFAULT_DEVICE_MAX_DISPENSE_MS,
		group: "device",
		editable: false,
	},
	{
		id: "calibration_max_grams",
		key: "calibration_max_grams",
		min: 100,
		max: 5000,
		integer: false,
		defaultValue: 5000,
		group: "runtime",
		editable: false,
	},
	{
		id: "calibration_max_dispense_ms",
		key: "calibration_max_dispense_ms",
		min: 10000,
		max: 600000,
		integer: true,
		defaultValue: 600000,
		group: "runtime",
		editable: false,
	},
	{
		id: "brownout_hold_s",
		key: "brownout_hold_s",
		min: 10,
		max: 3600,
		integer: true,
		defaultValue: 60,
		group: "gate",
		editable: true,
	},
	{
		id: "safe_mode_abnormal_window_s",
		key: "safe_mode_abnormal_window_s",
		min: 60,
		max: 86400,
		integer: true,
		defaultValue: 600,
		group: "gate",
		editable: true,
	},
	{
		id: "safe_mode_abnormal_threshold",
		key: "safe_mode_abnormal_threshold",
		min: 2,
		max: 10,
		integer: true,
		defaultValue: 3,
		group: "gate",
		editable: true,
	},
	{
		id: "safe_mode_quiet_s",
		key: "safe_mode_quiet_s",
		min: 60,
		max: 86400,
		integer: true,
		defaultValue: 1800,
		group: "gate",
		editable: true,
	},
	{
		id: "safe_mode_healthy_clear_s",
		key: "safe_mode_healthy_clear_s",
		min: 60,
		max: 86400,
		integer: true,
		defaultValue: 600,
		group: "gate",
		editable: true,
	},
	{
		// #661: the motor floor. 250 ms is 1 g at the shipped 4 g/s rate, the
		// smallest dose any feeding field allows, so the default refuses nothing
		// the console can request today. Lower it only to the measured shortest
		// pulse that still turns this auger; a sub-floor dose is refused with
		// `dose_below_min_pulse` rather than dispensed short.
		id: "motor_min_pulse_ms",
		key: "motor_min_pulse_ms",
		min: MOTOR_MIN_PULSE_MS_MIN,
		max: MOTOR_MIN_PULSE_MS_MAX,
		integer: true,
		defaultValue: DEFAULT_MOTOR_MIN_PULSE_MS,
		group: "gate",
		editable: true,
	},

	// Per-device feeding values - read from EnergyDevice on every poll.
	{
		id: "grams_per_feeding",
		key: "grams_per_feeding",
		min: 1,
		max: 5000,
		integer: false,
		defaultValue: 150,
		group: "device",
		editable: false,
	},
	{
		id: "button_feed_grams",
		key: "button_feed_grams",
		min: 1,
		max: 5000,
		integer: false,
		defaultValue: 80,
		group: "device",
		editable: false,
	},
	{
		id: "grams_per_second",
		key: "grams_per_second",
		min: 0.5,
		max: 50,
		integer: false,
		defaultValue: 4,
		group: "device",
		editable: false,
	},
	{
		id: "temp_offset_c",
		key: "temp_offset_c",
		min: -20,
		max: 20,
		integer: false,
		defaultValue: 0,
		group: "device",
		editable: false,
	},
	{
		id: "hopper_full_cm",
		key: "hopper_full_cm",
		min: 0.1,
		max: 200,
		integer: false,
		defaultValue: 5,
		group: "device",
		editable: false,
	},
	{
		id: "hopper_empty_cm",
		key: "hopper_empty_cm",
		min: 0.1,
		max: 500,
		integer: false,
		defaultValue: 30,
		group: "device",
		editable: false,
	},
	{
		id: "hopper_low_pct",
		key: "hopper_low_pct",
		min: 1,
		max: 90,
		integer: false,
		defaultValue: 20,
		group: "device",
		editable: false,
	},
	// Expected-sensor policy. A missing probe/sensor is a fault by default; the
	// dashboard can mark one as intentionally unplugged for this installation.
	// Integer 0/1 (the firmware reads them with the integer envelope) and
	// `defaultValue: 1` keeps an old server's silence = "expected".
	{
		id: "water_temp_expected",
		key: "water_temp_expected",
		min: 0,
		max: 1,
		integer: true,
		defaultValue: 1,
		group: "device",
		editable: false,
	},
	{
		id: "hopper_expected",
		key: "hopper_expected",
		min: 0,
		max: 1,
		integer: true,
		defaultValue: 1,
		group: "device",
		editable: false,
	},
	{
		id: "hopper_refill_margin_pct",
		key: "hopper_refill_margin_pct",
		min: 0,
		max: 50,
		integer: false,
		defaultValue: 10,
		group: "device",
		editable: false,
		surface: "hopper_filter",
	},

	// Hopper filter tuning (guards the reading against field noise).
	{
		id: "hopper_reject_below_cm",
		key: "hopper_reject_below_cm",
		min: 0,
		max: 50,
		integer: false,
		defaultValue: 2,
		group: "runtime",
		editable: false,
		surface: "hopper_filter",
	},
	{
		id: "hopper_reject_above_margin_cm",
		key: "hopper_reject_above_margin_cm",
		min: 0,
		max: 100,
		integer: false,
		defaultValue: 10,
		group: "runtime",
		editable: false,
		surface: "hopper_filter",
	},
	{
		id: "hopper_ema_alpha",
		key: "hopper_ema_alpha",
		min: 0.05,
		max: 1,
		integer: false,
		defaultValue: 0.35,
		group: "runtime",
		editable: false,
		surface: "hopper_filter",
	},
	{
		id: "hopper_jump_pct",
		key: "hopper_jump_pct",
		min: 1,
		max: 100,
		integer: false,
		defaultValue: 15,
		group: "runtime",
		editable: false,
		surface: "hopper_filter",
	},
	{
		id: "hopper_persist_cycles",
		key: "hopper_persist_cycles",
		min: 1,
		max: 20,
		integer: true,
		defaultValue: 3,
		group: "runtime",
		editable: false,
		surface: "hopper_filter",
	},
	{
		id: "hopper_state_hold_s",
		key: "hopper_state_hold_s",
		min: 0,
		max: 86400,
		integer: true,
		defaultValue: 600,
		group: "runtime",
		editable: false,
		surface: "hopper_filter",
	},

	// Button guard (debounce, boot grace, quiet window, cooldown, noise guard).
	{
		id: "button_debounce_ms",
		key: "button_debounce_ms",
		min: 10,
		max: 2000,
		integer: true,
		defaultValue: 250,
		group: "runtime",
		editable: false,
	},
	{
		id: "button_startup_grace_ms",
		key: "button_startup_grace_ms",
		min: 0,
		max: 60000,
		integer: true,
		defaultValue: 5000,
		group: "runtime",
		editable: false,
	},
	{
		id: "button_quiet_after_dispense_ms",
		key: "button_quiet_after_dispense_ms",
		min: 0,
		max: 60000,
		integer: true,
		defaultValue: 2000,
		group: "runtime",
		editable: false,
	},
	{
		id: "button_cooldown_ms",
		key: "button_cooldown_ms",
		min: 0,
		max: 3600000,
		integer: true,
		defaultValue: 30000,
		group: "runtime",
		editable: false,
	},
	{
		id: "button_log_interval_ms",
		key: "button_log_interval_ms",
		min: 1000,
		max: 600000,
		integer: true,
		defaultValue: 10000,
		group: "runtime",
		editable: false,
	},
	{
		id: "button_noise_window_ms",
		key: "button_noise_window_ms",
		min: 1000,
		max: 3600000,
		integer: true,
		defaultValue: 60000,
		group: "runtime",
		editable: false,
	},
	{
		id: "button_noise_max",
		key: "button_noise_max",
		min: 1,
		max: 50,
		integer: true,
		defaultValue: 5,
		group: "runtime",
		editable: false,
	},
	{
		id: "button_disable_ms",
		key: "button_disable_ms",
		min: 1000,
		max: 86400000,
		integer: true,
		defaultValue: 600000,
		group: "runtime",
		editable: false,
	},

	// Polling and the I-95 connectivity diagnostic (the server still classifies).
	{
		id: "heartbeat_interval_s",
		key: "heartbeat_interval_s",
		min: 2,
		max: 300,
		integer: true,
		defaultValue: 5,
		group: "runtime",
		editable: false,
	},
	{
		id: "weak_after_min",
		key: "weak_after_min",
		min: 1,
		max: 60,
		integer: true,
		defaultValue: 4,
		group: "diagnostic",
		editable: false,
	},
	{
		id: "offline_after_min",
		key: "offline_after_min",
		min: 5,
		max: 180,
		integer: true,
		defaultValue: 5,
		group: "diagnostic",
		editable: false,
	},

	// OTA pre-flight and timeouts (guards stay mandatory; only their values move).
	// Editable through the OTA rollout-policy form (issue #660) - `surface: "ota"`.
	{
		id: "ota_check_interval_s",
		key: "ota_check_interval_s",
		min: 300,
		max: 86400,
		integer: true,
		defaultValue: 1800,
		group: "runtime",
		editable: false,
		surface: "ota",
	},
	{
		id: "ota_min_uptime_s",
		key: "ota_min_uptime_s",
		min: 60,
		max: 86400,
		integer: true,
		defaultValue: 600,
		group: "runtime",
		editable: false,
		surface: "ota",
	},
	{
		id: "ota_min_rssi_dbm",
		key: "ota_min_rssi_dbm",
		min: -100,
		max: -30,
		integer: true,
		defaultValue: -75,
		group: "runtime",
		editable: false,
		surface: "ota",
	},
	{
		id: "ota_feed_guard_min",
		key: "ota_feed_guard_min",
		min: 5,
		max: 240,
		integer: true,
		defaultValue: 20,
		group: "runtime",
		editable: false,
		surface: "ota",
	},
	{
		id: "ota_window_start_min",
		key: "ota_window_start_min",
		min: 0,
		max: 1440,
		integer: true,
		defaultValue: 600,
		group: "runtime",
		editable: false,
		surface: "ota",
	},
	{
		id: "ota_window_end_min",
		key: "ota_window_end_min",
		min: 0,
		max: 1440,
		integer: true,
		defaultValue: 900,
		group: "runtime",
		editable: false,
		surface: "ota",
	},
	{
		id: "ota_min_free_heap_bytes",
		key: "ota_min_free_heap_bytes",
		min: 20000,
		max: 200000,
		integer: true,
		defaultValue: 60000,
		group: "runtime",
		editable: false,
		surface: "ota",
	},
	{
		id: "ota_no_data_timeout_ms",
		key: "ota_no_data_timeout_ms",
		min: 10000,
		max: 600000,
		integer: true,
		defaultValue: 60000,
		group: "runtime",
		editable: false,
		surface: "ota",
	},
	{
		id: "ota_download_timeout_ms",
		key: "ota_download_timeout_ms",
		min: 60000,
		max: 3600000,
		integer: true,
		defaultValue: 900000,
		group: "runtime",
		editable: false,
		surface: "ota",
	},
	{
		id: "ota_health_check_timeout_ms",
		key: "ota_health_check_timeout_ms",
		min: 60000,
		max: 1800000,
		integer: true,
		defaultValue: 300000,
		group: "runtime",
		editable: false,
		surface: "ota",
	},
] as const;

export type FirmwareValues = Record<string, number>;

const FIELD_BY_ID = new Map(FIRMWARE_FIELDS.map((field) => [field.id, field]));

export function firmwareField(id: string): FirmwareFieldSpec | undefined {
	return FIELD_BY_ID.get(id);
}

/** The compile-time defaults, exactly as firmware 1.6.x behaved. */
export const FIRMWARE_DEFAULTS: FirmwareValues = Object.fromEntries(
	FIRMWARE_FIELDS.map((field) => [field.id, field.defaultValue]),
);

/**
 * The expected device beat, in seconds (#662).
 *
 * `heartbeat_interval_s` is deliberately firmware-only (`editable: false`): the
 * dashboard never sets it, and the device keeps whatever its config carries.
 * The app needs one number only - the cadence a reachable unit is expected to
 * beat at, used to size the connectivity gap threshold. Exported once so no
 * module invents a second cadence; `firmware-config.test.ts` pins it to the
 * header's default.
 */
export const FIRMWARE_HEARTBEAT_INTERVAL_S = FIRMWARE_DEFAULTS.heartbeat_interval_s;

/** Editable gate fields, in display order. */
export const FIRMWARE_GATE_FIELDS = FIRMWARE_FIELDS.filter((field) => field.editable);

/**
 * OTA rollout-policy fields (issue #660), in display order.
 *
 * These ten keys were settable on the device but had no dashboard surface, so
 * every unit stayed on the compile-time values. They share the same
 * `firmware.gates` row and the same envelope as the gates; only the form and
 * the writer differ (`setFirmwareOtaPolicy`).
 */
export const FIRMWARE_OTA_FIELDS = FIRMWARE_FIELDS.filter((field) => field.surface === "ota");

/** The OTA policy ids, for callers that only need the names. */
export const FIRMWARE_OTA_POLICY_IDS: readonly string[] = FIRMWARE_OTA_FIELDS.map(
	(field) => field.id,
);

/**
 * Hopper filter tuning (issue #659), in display order.
 *
 * These seven keys guard the ultrasonic reading against field noise and were
 * `editable: false` with no dashboard surface, so a bouncing sensor could only
 * be adapted with a firmware build. They stay out of the platform gate form
 * (`editable` is still false) because the right filter depends on one
 * installation, not on the whole platform: the *device row* carries them and
 * `buildFirmwareConfig` overlays them onto the poll response like the hopper
 * geometry. Envelope and defaults are the firmware's own, taken from the same
 * table `firmware-config.test.ts` pins to `firmware-main/config.h`.
 */
export const FIRMWARE_HOPPER_FILTER_FIELDS = FIRMWARE_FIELDS.filter(
	(field) => field.surface === "hopper_filter",
);

/** Per-device overrides keyed by the firmware field id; absent/null keeps the default. */
export type FirmwareHopperFilterOverrides = Partial<Record<string, number | null | undefined>>;

/**
 * PlatformAuditLog action recorded when the OTA rollout policy changes.
 *
 * The reader (`lib/settings/ota-policy.ts`) compares the newest row with this
 * action to each device's config echo. The writer passes the same string
 * literally, because a `"use server"` module may only export async functions;
 * `ota-policy.test.ts` fails if either side drifts.
 */
export const FIRMWARE_OTA_POLICY_AUDIT_ACTION = "platform.settings.firmware_ota_policy";

/** The ten policy values out of a normalized firmware value map. */
export function otaPolicyValues(values: FirmwareValues): FirmwareValues {
	return Object.fromEntries(FIRMWARE_OTA_FIELDS.map((field) => [field.id, values[field.id]]));
}

/**
 * True when the rollout window has a positive length.
 *
 * The firmware refuses the whole config when `start >= end`, so the writer must
 * refuse it too. `normalizeFirmwareValues` repairs an inverted stored pair to
 * the defaults, which would make a saved-but-refused window look applied.
 */
export function isOtaWindowValid(startMinute: number, endMinute: number): boolean {
	return startMinute < endMinute;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Clamp one value into its envelope; a non-number falls back to the default. */
export function clampFirmwareValue(field: FirmwareFieldSpec, value: unknown): number {
	const candidate =
		typeof value === "string" && value.trim() !== "" ? Number(value) : (value as number);
	if (typeof candidate !== "number" || !Number.isFinite(candidate)) return field.defaultValue;
	const rounded = field.integer ? Math.round(candidate) : candidate;
	return Math.min(Math.max(rounded, field.min), field.max);
}

/** True when the value is inside the envelope (and whole when it must be). */
export function isWithinFirmwareField(field: FirmwareFieldSpec, value: unknown): boolean {
	if (typeof value !== "number" || !Number.isFinite(value)) return false;
	if (field.integer && !Number.isInteger(value)) return false;
	return value >= field.min && value <= field.max;
}

/**
 * Coerce a stored `firmware.gates` object into usable values.
 *
 * Unknown keys are dropped, out-of-range numbers clamp to the envelope and a
 * missing/!number falls back to the default, so a hand-edited row can never
 * raise a guard. `hopper_full_cm >= hopper_empty_cm` is repaired to the default
 * geometry because an inverted pair would break the percentage conversion.
 */
export function normalizeFirmwareValues(value: unknown): FirmwareValues {
	const source = isRecord(value) ? value : {};
	const out: FirmwareValues = { ...FIRMWARE_DEFAULTS };
	for (const field of FIRMWARE_FIELDS) {
		if (source[field.id] !== undefined) {
			out[field.id] = clampFirmwareValue(field, source[field.id]);
		}
	}
	if (!(out.hopper_full_cm < out.hopper_empty_cm)) {
		out.hopper_full_cm = firmwareField("hopper_full_cm")?.defaultValue ?? 5;
		out.hopper_empty_cm = firmwareField("hopper_empty_cm")?.defaultValue ?? 30;
	}
	if (!(out.ota_window_start_min < out.ota_window_end_min)) {
		out.ota_window_start_min = firmwareField("ota_window_start_min")?.defaultValue ?? 600;
		out.ota_window_end_min = firmwareField("ota_window_end_min")?.defaultValue ?? 900;
	}
	return out;
}

export interface FirmwareConfig extends Record<string, number> {
	version: number;
	rev: number;
}

export interface DeviceConfigInput {
	gramsPerFeeding: number | null | undefined;
	buttonFeedGrams: number | null | undefined;
	gramsPerSecond: number | null | undefined;
	tempOffsetC: number | null | undefined;
	hopperFullCm: number | null | undefined;
	hopperEmptyCm: number | null | undefined;
	/**
	 * Expected-sensor policy (per device). A missing probe/sensor is a fault by
	 * default; `false` marks it as intentionally unplugged. Absent keeps the
	 * firmware's "expected" default, so an older call site changes nothing.
	 */
	waterTempExpected?: boolean | null;
	hopperExpected?: boolean | null;
	/** Resolved daily ceiling (`resolveDailyCapG`), already factor/hopper capped; 0 = unlimited. */
	dailyCapG: number;
	/** Resolved relay-time cap; absent keeps the gate value, null uses the field default. */
	maxDispenseMs?: number | null;
	/** Resolved per-device limits (#1049). Absent keeps the stored gate value. */
	maxDispensesPerHour?: number | null;
	minDispenseGapS?: number | null;
	motorMinPulseMs?: number | null;
	/**
	 * Per-device hopper filter tuning (issue #659), keyed by firmware field id.
	 * A null/absent key keeps the stored gate value, which is the compile-time
	 * default for these seven.
	 */
	hopperFilter?: FirmwareHopperFilterOverrides | null;
}

export interface BuildFirmwareConfigInput {
	device: DeviceConfigInput;
	/** Normalized stored values (`getFirmwareGates`). */
	gates: FirmwareValues;
	/** I-95 device connectivity policy (informational, echoed in `diag`). */
	deviceStatus?: { weakAfterMin?: number | null; offlineAfterMin?: number | null };
	/**
	 * #456 organization settings. `hopperLowPct` is the threshold the org set
	 * (5-50), sent to 1.7.0+ firmware as `hopper_low_pct`. Absent or null keeps
	 * the stored gate/default value instead of resetting it.
	 */
	org?: { hopperLowPct?: number | null };
}

/**
 * Build the `config` object for one device.
 *
 * Device values and the resolved daily ceiling are overlaid on the stored gate
 * values, then every field is clamped into the envelope one last time. The
 * result is what the firmware validates, so a bad device row cannot raise a
 * bound; the firmware would reject it and keep last-good either way.
 */
export function buildFirmwareConfig(input: BuildFirmwareConfigInput): FirmwareConfig {
	const values: FirmwareValues = { ...input.gates };

	const set = (id: string, value: number | null | undefined) => {
		const field = firmwareField(id);
		if (!field) return;
		values[id] = value === null || value === undefined ? field.defaultValue : value;
	};

	// A boolean column rides the integer 0/1 envelope; absent keeps "expected".
	const setFlag = (id: string, expected: boolean | null | undefined) => {
		set(id, expected === null || expected === undefined ? undefined : expected ? 1 : 0);
	};

	set("grams_per_feeding", input.device.gramsPerFeeding);
	set("button_feed_grams", input.device.buttonFeedGrams);
	set("grams_per_second", input.device.gramsPerSecond);
	set("temp_offset_c", input.device.tempOffsetC);
	set("hopper_full_cm", input.device.hopperFullCm);
	set("hopper_empty_cm", input.device.hopperEmptyCm);
	setFlag("water_temp_expected", input.device.waterTempExpected);
	setFlag("hopper_expected", input.device.hopperExpected);
	// #1049: 0 passes through untouched (max_grams_per_day 0 = unlimited).
	set("max_grams_per_day", input.device.dailyCapG);
	// Per-device dispensing limits override the stored gates only when the
	// resolved value is present; `undefined` keeps the gate/default, `null`
	// falls back to the per-device field default.
	const setResolved = (id: string, value: number | null | undefined) => {
		if (value === undefined) return;
		set(id, value);
	};
	setResolved("max_dispense_ms", input.device.maxDispenseMs);
	setResolved("max_dispenses_per_hour", input.device.maxDispensesPerHour);
	setResolved("min_dispense_gap_s", input.device.minDispenseGapS);
	setResolved("motor_min_pulse_ms", input.device.motorMinPulseMs);
	set("weak_after_min", input.deviceStatus?.weakAfterMin);
	set("offline_after_min", input.deviceStatus?.offlineAfterMin);

	// #659: the hopper filter is tuned per device. A unit that never had it
	// written keeps the firmware's compile-time value.
	for (const field of FIRMWARE_HOPPER_FILTER_FIELDS) {
		set(field.id, input.device.hopperFilter?.[field.id]);
	}

	// #456: the organization's hopper threshold overrides the stored gate value.
	// Unlike `set`, a missing value leaves the gate/default alone: the org row is
	// optional, and "no value" must not push the unit back to 20 %.
	const orgHopperLowPct = input.org?.hopperLowPct;
	if (typeof orgHopperLowPct === "number" && Number.isFinite(orgHopperLowPct)) {
		values.hopper_low_pct = orgHopperLowPct;
	}

	if (!(values.hopper_full_cm < values.hopper_empty_cm)) {
		values.hopper_full_cm = firmwareField("hopper_full_cm")?.defaultValue ?? 5;
		values.hopper_empty_cm = firmwareField("hopper_empty_cm")?.defaultValue ?? 30;
	}

	const normalized = normalizeFirmwareValues(values);
	const config = {
		version: FIRMWARE_CONFIG_VERSION,
		rev: 0,
		...normalized,
	};
	config.rev = firmwareConfigRev(config);
	return config as FirmwareConfig;
}

/** FNV-1a over the canonical field order: stable across processes and deploys. */
export function firmwareConfigRev(values: FirmwareValues): number {
	let hash = 0x811c9dc5;
	const text = FIRMWARE_FIELDS.map((field) => `${field.id}=${values[field.id]}`).join("&");
	for (let i = 0; i < text.length; i += 1) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	// ArduinoJson parses `rev` as uint32; keep it inside a signed 32-bit range so
	// a JavaScript consumer and the device agree (it is only an echo).
	return hash & 0x7fffffff;
}

/** Digits used per unit in human text (grams, seconds) - no thousands separator. */
export function formatFirmwareValue(value: number): string {
	return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}
