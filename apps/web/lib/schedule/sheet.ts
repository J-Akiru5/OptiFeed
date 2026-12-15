import prisma from "@/lib/prisma";
import { resolveCurrentSchedule } from "./resolve-current";
import { feedingSlotMinutes, formatClock } from "./slots";

/**
 * The feeding schedule as sheet rows (I-107): one row per meal, in feeding
 * order, from the schedule the dashboard shows (a pending change wins over the
 * last applied one). `grams` is the dose the feeder currently derives from the
 * pond settings; `enabled` mirrors the schedule pause.
 */
export async function buildScheduleRows(
	pondId: string,
): Promise<{ time: string; grams: number | null; enabled: boolean }[]> {
	const device = await prisma.energyDevice.findFirst({
		where: { pondId },
		orderBy: { createdAt: "asc" },
		select: { id: true, isPaused: true, gramsPerFeeding: true },
	});
	const config = await resolveCurrentSchedule(pondId, device?.id ?? null);
	if (!config) return [];

	const minutesOf = (value: Date) => value.getUTCHours() * 60 + value.getUTCMinutes();
	return feedingSlotMinutes(
		minutesOf(config.scheduleStart),
		minutesOf(config.scheduleEnd),
		config.feedsPerDay,
	).map((minutes) => ({
		time: formatClock(minutes),
		grams: device?.gramsPerFeeding ?? null,
		enabled: !(device?.isPaused ?? false),
	}));
}
