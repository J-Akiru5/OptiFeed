import type { FeedNowLimit } from "@/lib/limits";

/**
 * The Feed Now ceiling was removed with the daily feed ceiling.
 *
 * Kept as a temporary compatibility shim for #1046-owned pages/components
 * (`dashboard/page.tsx`, `dashboard/schedule/page.tsx`, `FeedNowButton`,
 * `EnergyControllerCard`, `ScheduleControls`): returning null makes every one
 * of them render without a limit hint and send the full scheduled dose.
 */
export interface FeedNowLimitDevice {
	id: string;
}

export async function getFeedNowLimitForDevice(
	_device: FeedNowLimitDevice,
): Promise<FeedNowLimit | null> {
	return null;
}
