import { manilaDayRange } from "@/lib/feed/day";
import {
	HARD_DAILY_CAP_G,
	type FeedNowLimit,
	resolveDailyCapG,
	resolveFeedNowLimitG,
} from "@/lib/limits";
import prisma from "@/lib/prisma";
import { getFeedingLimits } from "@/lib/settings/feeding-caps";

/**
 * The effective Feed Now ceiling for a device (issue #387 / #398), loaded on
 * the server so every dialog can show it before the request is sent.
 *
 * The scheduled soft cap and the compiled hard ceiling are resolved here with
 * the same rule `createManualFeedRequest` enforces. Usage is read from actual
 * dispenses (`FeedEvent`) plus in-flight manual requests, not from requested
 * grams, so the dialog and the command cannot disagree after a short dose.
 */
export interface FeedNowLimitDevice {
	id: string;
	dailyCapG: number | null;
	hopperCapacityG: number | null;
	humanOverrideBypassesScheduledCap: boolean;
}

export async function getFeedNowLimitForDevice(device: FeedNowLimitDevice): Promise<FeedNowLimit> {
	const limits = await getFeedingLimits();
	const day = manilaDayRange();

	// The dialog only needs the limit; if the usage read fails (for example in
	// a page test double), fall back to zero used today. The manual-feed command
	// re-reads the usage and enforces the caps server-side.
	let scheduledUsedG = 0;
	let totalUsedG = 0;
	try {
		const actual = await prisma.feedEvent.groupBy({
			by: ["source"],
			where: {
				deviceId: device.id,
				eventType: "feed_dispensed",
				receivedAt: { gte: day.start, lt: day.end },
			},
			_sum: { grams: true },
		});
		const actualFor = (sources: readonly string[]) =>
			actual
				.filter((row) => row.source !== null && sources.includes(row.source))
				.reduce((sum, row) => sum + (row._sum.grams ?? 0), 0);
		scheduledUsedG = actualFor(["scheduled"]);
		const machineUsedG = actualFor(["scheduled", "dashboard", "button"]);
		const inFlight = await prisma.feedRequest.aggregate({
			where: {
				deviceId: device.id,
				kind: "feed",
				status: { in: ["pending", "dispatched"] },
				createdAt: { gte: day.start, lt: day.end },
			},
			_sum: { grams: true },
		});
		totalUsedG = machineUsedG + (inFlight._sum.grams ?? 0);
	} catch {
		scheduledUsedG = 0;
		totalUsedG = 0;
	}

	return resolveFeedNowLimitG({
		dailyCapG: resolveDailyCapG({
			configuredCapG: device.dailyCapG,
			hopperCapacityG: device.hopperCapacityG,
			dailyCapFactor: limits.dailyCapFactor,
		}),
		usedTodayG: totalUsedG,
		scheduledUsedG,
		hardCapG: HARD_DAILY_CAP_G,
		humanOverrideBypassesScheduledCap: device.humanOverrideBypassesScheduledCap,
	});
}
