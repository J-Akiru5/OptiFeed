"use server";

import { getCurrentPondOwnerId, requireWriteAccess } from "@/lib/auth/session";
import { startOfDayInTimeZone } from "@/lib/chart-windows";
import { PH_TZ } from "@/lib/constants";
import { feedGramsSchema, formatZodError } from "@/lib/limits";
import { getActivePond } from "@/lib/pond-selection";
import prisma from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { z } from "zod";

const sourceSchema = z.enum(["hand_fed", "dashboard", "button"]);
const inputSchema = z.object({
	deviceId: z.string().min(1),
	grams: feedGramsSchema,
	source: sourceSchema,
	fedAt: z.string().min(1),
	note: z.string().trim().max(200).optional(),
});

export type LogManualFeedInput = z.infer<typeof inputSchema>;
export type LogManualFeedSource = z.infer<typeof sourceSchema>;

export type LogManualFeedResult =
	| { success: true; id: string; grams: number; source: LogManualFeedSource; replaced: boolean }
	| { success: false; error: string };

/**
 * Record feed the device did not report: a hand-fed daily total, or a manual
 * dispense the operator forgot to trigger from the app.
 *
 * This writes a history row only. It never sends a command to the feeder.
 * A hand-fed day is one row by definition, so logging the same local day twice
 * replaces the existing row instead of double-counting it.
 */
export async function logManualFeed(input: LogManualFeedInput): Promise<LogManualFeedResult> {
	try {
		await requireWriteAccess();
		const ownerId = await getCurrentPondOwnerId();
		const pond = await getActivePond();
		if (!pond) return { success: false, error: "No active pond." };

		const parsed = inputSchema.safeParse(input);
		if (!parsed.success) {
			return { success: false, error: formatZodError(parsed.error) };
		}
		const { deviceId, source, note } = parsed.data;
		const grams = Math.round(parsed.data.grams * 10) / 10;
		const fedAt = new Date(parsed.data.fedAt);
		if (Number.isNaN(fedAt.getTime())) {
			return { success: false, error: "Invalid feed time." };
		}
		if (fedAt.getTime() > Date.now() + 5 * 60_000) {
			return { success: false, error: "The feed time cannot be in the future." };
		}

		const device = await prisma.energyDevice.findFirst({
			where: { id: deviceId, pondId: pond.id, pond: { ownerId } },
			select: { id: true },
		});
		if (!device) return { success: false, error: "Feeder not found for this pond." };

		const dayStart = startOfDayInTimeZone(fedAt, PH_TZ);
		const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

		const saved = await prisma.$transaction(async (tx) => {
			let id: string;
			let replaced = false;
			let previous: Array<{ id: string; grams: number | null }> = [];

			if (source === "hand_fed") {
				const existing = await tx.feedEvent.findMany({
					where: {
						deviceId: device.id,
						eventType: "feed_dispensed",
						source: "hand_fed",
						receivedAt: { gte: dayStart, lt: dayEnd },
					},
					orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
					select: { id: true, grams: true },
				});
				previous = existing;
				const [first, ...extras] = existing;
				if (first) {
					await tx.feedEvent.update({
						where: { id: first.id },
						data: {
							grams,
							timestamp: fedAt.toISOString(),
							receivedAt: fedAt,
							dataSource: "manual",
						},
					});
					id = first.id;
					replaced = true;
					for (const extra of extras) {
						await tx.feedEvent.update({
							where: { id: extra.id },
							data: { grams: 0, dataSource: "adjusted" },
						});
					}
				} else {
					const created = await tx.feedEvent.create({
						data: {
							deviceId: device.id,
							eventId: `manual-${crypto.randomUUID()}`,
							eventType: "feed_dispensed",
							timestamp: fedAt.toISOString(),
							grams,
							source,
							receivedAt: fedAt,
							dataSource: "manual",
							farmId: pond.farmId,
						},
						select: { id: true },
					});
					id = created.id;
				}
			} else {
				const created = await tx.feedEvent.create({
					data: {
						deviceId: device.id,
						eventId: `manual-${crypto.randomUUID()}`,
						eventType: "feed_dispensed",
						timestamp: fedAt.toISOString(),
						grams,
						source,
						receivedAt: fedAt,
						dataSource: "manual",
						farmId: pond.farmId,
					},
					select: { id: true },
				});
				id = created.id;
			}

			await tx.deviceStateEvent.create({
				data: {
					deviceId: device.id,
					eventType: "data_imported",
					source: "user",
					actorId: ownerId,
					farmId: pond.farmId,
					metadata: {
						kind: "manual_feed_entry",
						source,
						grams,
						fedAt: fedAt.toISOString(),
						note: note ?? null,
						replaced,
						previous,
					},
				},
			});

			return { id, replaced };
		});

		revalidatePath("/[locale]/(dashboard)/dashboard/history", "page");
		revalidatePath("/[locale]/(dashboard)/dashboard", "page");
		return { success: true, ...saved, grams, source };
	} catch (error) {
		console.error("[feed] logManualFeed failed:", error);
		return { success: false, error: "Could not log this feed. Try again." };
	}
}
