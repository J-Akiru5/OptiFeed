/**
 * One-shot device sync contract.
 *
 * The server cannot open a connection to an ESP32 behind NAT. A sync request
 * is a short-lived marker that the unit consumes on its next authenticated
 * feed-command poll, followed by a heartbeat carrying the marker id back.
 */
export const DEVICE_SYNC_REQUEST_TTL_MS = 30_000;

export interface DeviceSyncMetadata {
	requestedAt?: unknown;
	acknowledgedAt?: unknown;
	firmwareVersion?: unknown;
	protocol?: unknown;
}

export function readDeviceSyncMetadata(value: unknown): DeviceSyncMetadata {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as DeviceSyncMetadata)
		: {};
}

export function isDeviceSyncAcknowledged(value: unknown): boolean {
	return typeof readDeviceSyncMetadata(value).acknowledgedAt === "string";
}
