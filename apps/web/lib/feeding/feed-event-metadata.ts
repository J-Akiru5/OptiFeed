import { Prisma, type PrismaClient } from "@prisma/client";

export type FeedEventSource = "scheduled" | "dashboard" | "button" | "calibration";

export function classificationForSource(
	source: FeedEventSource,
): "legacy" | "scheduled" | "manual" | "calibration" {
	if (source === "calibration") return "calibration";
	if (source === "dashboard" || source === "button") return "manual";
	return "scheduled";
}

export interface FeedEventMetadataInput {
	deviceId: string;
	source: FeedEventSource;
	grams: number;
	feedRequestId?: string | null;
	feedProfileId?: string | null;
	feedingScheduleId?: string | null;
	calibrationRunId?: string | null;
	executionKey?: string | null;
	targetDurationMs?: number | null;
	actualDurationMs?: number | null;
	actualGrams?: number | null;
	deviceResponse?: string | null;
	initiatedById?: string | null;
}

/**
 * Enrich a dispense event with its configured-feeding provenance. Only fields
 * supplied by the device or its request are used; no runtime, weight or
 * calibration is inferred from the relay duration. Every link is scoped to the
 * reporting device/farm so a device cannot copy another tenant's provenance.
 */
export async function buildFeedEventMetadata(
	prisma: PrismaClient,
	input: FeedEventMetadataInput,
): Promise<Record<string, unknown>> {
	// Provenance enrichment is additive and must never cost the device its
	// feed_dispensed audit row: a lookup failure keeps the supplied IDs.
	type RequestProvenance = {
		feedProfileId: string | null;
		calibrationRuns?: Array<{ id: string; feedProfileId?: string | null }>;
	};
	let request: RequestProvenance | null = null;
	try {
		request = input.feedRequestId
			? await prisma.feedRequest.findUnique({
					where: { id: input.feedRequestId, deviceId: input.deviceId },
					include: {
						feedProfile: true,
						calibrationRuns: {
							where: { deviceId: input.deviceId },
							orderBy: [{ createdAt: "desc" }, { id: "desc" }],
							take: 1,
						},
					},
				})
			: null;
	} catch {
		request = null;
	}

	// A request's own link wins over a client-supplied conflicting profile id.
	const requestedProfileId = input.feedProfileId ?? null;
	let feedProfileId: string | null = null;
	if (request?.feedProfileId) {
		feedProfileId = request.feedProfileId;
	} else if (requestedProfileId && (!request || requestedProfileId === request.feedProfileId)) {
		feedProfileId = requestedProfileId;
	}

	let feedingScheduleId: string | null = null;
	if (input.feedingScheduleId) {
		try {
			const schedule = await prisma.feedingSchedule.findFirst({
				where: {
					id: input.feedingScheduleId,
					deviceId: input.deviceId,
					...(feedProfileId ? { feedProfileId } : {}),
				},
				select: { id: true },
			});
			feedingScheduleId = schedule?.id ?? null;
		} catch {
			feedingScheduleId = null;
		}
	}

	const requestCalibration = request?.calibrationRuns?.[0] ?? null;
	const requestCalibrationId =
		requestCalibration &&
		(feedProfileId === null || requestCalibration.feedProfileId === feedProfileId)
			? requestCalibration.id
			: null;
	let calibrationRunId = requestCalibrationId ?? input.calibrationRunId ?? null;
	let snapshot: Record<string, unknown> | null = null;

	if (feedProfileId) {
		let farmId: string | null = null;
		try {
			const device = await prisma.energyDevice.findUnique({
				where: { id: input.deviceId },
				select: { pond: { select: { farmId: true } } },
			});
			farmId = device?.pond?.farmId ?? null;
		} catch {
			farmId = null;
		}
		let profile: Awaited<ReturnType<typeof prisma.feedProfile.findUnique>> | null = null;
		try {
			profile = farmId
				? await prisma.feedProfile.findUnique({
						where: { id: feedProfileId, farmId },
					})
				: null;
		} catch {
			profile = null;
		}
		if (!profile) {
			// An unowned/foreign profile id is discarded rather than linked.
			feedProfileId = null;
			calibrationRunId = null;
			feedingScheduleId = null;
		} else {
			let calibration: Awaited<ReturnType<typeof prisma.calibrationRun.findFirst>> | null = null;
			try {
				calibration = calibrationRunId
					? await prisma.calibrationRun.findFirst({
							where: {
								id: calibrationRunId,
								deviceId: input.deviceId,
								feedProfileId,
							},
						})
					: await prisma.calibrationRun.findFirst({
							where: {
								deviceId: input.deviceId,
								feedProfileId,
								accepted: true,
							},
							orderBy: [{ createdAt: "desc" }, { id: "desc" }],
						});
			} catch {
				calibration = null;
			}
			calibrationRunId = calibration?.id ?? null;
			snapshot = {
				id: profile.id,
				name: profile.name,
				classification: profile.classification,
				pelletSizeMm: profile.pelletSizeMm,
				calibration: calibration
					? {
							id: calibration.id,
							durationMs: calibration.durationMs,
							measuredGrams: calibration.measuredGrams,
							rateGPerSecond: calibration.gramsPerSecondAfter,
							createdAt: calibration.createdAt.toISOString(),
						}
					: null,
			};
		}
	} else {
		feedProfileId = null;
		calibrationRunId = null;
		feedingScheduleId = null;
	}

	return {
		classification: classificationForSource(input.source),
		feedProfileId,
		feedingScheduleId,
		calibrationRunId,
		targetGrams: input.grams,
		targetDurationMs: input.targetDurationMs ?? null,
		actualDurationMs: input.actualDurationMs ?? null,
		actualGrams: input.actualGrams ?? null,
		initiatedById: input.initiatedById ?? null,
		executionKey:
			input.executionKey ?? (input.feedRequestId ? `request:${input.feedRequestId}` : null),
		deviceResponse: input.deviceResponse ?? null,
		feedProfileSnapshot: snapshot ?? Prisma.JsonNull,
	};
}
