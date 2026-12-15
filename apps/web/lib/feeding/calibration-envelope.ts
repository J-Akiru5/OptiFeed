import { GRAMS_PER_SECOND_MAX, GRAMS_PER_SECOND_MIN } from "@/lib/limits";

/**
 * True when a dispensing rate sits inside the firmware-enforced envelope.
 *
 * Kept free of server-only imports (Prisma) so client components can call it:
 * importing `lib/feeding/profiles.ts` from a `"use client"` module dragged the
 * Prisma runtime (`node:async_hooks`) into the browser build and broke it.
 */
export function isDispenseRateWithinEnvelope(rate: number): boolean {
	return Number.isFinite(rate) && rate >= GRAMS_PER_SECOND_MIN && rate <= GRAMS_PER_SECOND_MAX;
}
