import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return {
		useTranslations: (namespace: string) => createTranslator(namespace),
		useLocale: () => "en",
	};
});

vi.mock("@/i18n/routing", () => ({
	Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
		<a href={href}>{children}</a>
	),
}));

vi.mock("@/lib/actions/prediction", () => ({ applyPredictedGrams: vi.fn() }));
vi.mock("@/lib/api-client", () => ({
	apiPost: vi.fn(),
	ApiClientError: class ApiClientError extends Error {},
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { FeedingPredictionCard } from "@/components/FeedingPredictionCard";
import { computeDeterministicPrediction } from "@/lib/prediction";

const prediction = computeDeterministicPrediction(
	{
		feedingRatePct: 5,
		feedsPerDay: 2,
		population: 300,
		avgWeightKg: 0.272,
		latestFcr: 2.01,
		currentGrams: 355,
		hopperCapacityG: 4659,
		dailyCapG: 4659,
		lastSampleAt: new Date("2026-12-06T01:00:00Z"),
		isFallow: false,
		cycle: null,
	},
	new Date("2026-12-08T10:00:00Z"),
);

describe("FeedingPredictionCard cost", () => {
	it("shows the current and recommended cost at the pond feed price", () => {
		render(
			<FeedingPredictionCard
				deviceId="device-1"
				initialPrediction={prediction}
				canWrite={false}
				pondName="Demo Pond"
				feedPricePerKg={59}
			/>,
		);

		expect(screen.getByText("₱20.95")).toBeTruthy();
		expect(screen.getByText(/₱31.42 per feeding/)).toBeTruthy();
		expect(screen.getAllByText("₱62.83").length).toBeGreaterThan(0);
		expect(screen.getByText("Recommended daily")).toBeTruthy();
	});

	it("omits the cost lines when no feed price is set", () => {
		render(
			<FeedingPredictionCard
				deviceId="device-1"
				initialPrediction={prediction}
				canWrite={false}
				pondName="Demo Pond"
			/>,
		);

		expect(screen.queryByText(/₱/)).toBeNull();
	});
});
