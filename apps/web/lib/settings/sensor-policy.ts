import { z } from "zod";

/**
 * Expected-sensor policy for one device.
 *
 * A missing DS18B20 water-temperature probe or HC-SR04 hopper sensor is a FAULT
 * by default. Some installations deliberately run without one, so the dashboard
 * can mark it as intentionally unplugged instead of leaving the unit (and the
 * FAULT lamp) permanently faulted.
 *
 * The flags ride the existing poll response's `config` object as integer 0/1
 * (`water_temp_expected`, `hopper_expected`, `firmware/firmware-main/config.h`).
 * The write and its audit row commit together, like the button-dose change.
 */

/** `DeviceStateEvent` type written when the sensor policy changes. */
export const SENSOR_POLICY_CHANGED_EVENT = "sensor_policy_changed";

/** Both flags are required: the form always submits the pair. */
export const sensorPolicySchema = z.object({
	waterTempExpected: z.boolean(),
	hopperExpected: z.boolean(),
});

export type DeviceSensorPolicy = z.infer<typeof sensorPolicySchema>;
