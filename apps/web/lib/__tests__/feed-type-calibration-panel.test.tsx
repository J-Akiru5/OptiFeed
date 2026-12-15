import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return {
		useTranslations: (namespace: string) => createTranslator(namespace),
	};
});

const { refresh, actionMocks } = vi.hoisted(() => ({
	refresh: vi.fn(),
	actionMocks: {
		runCalibrationTest: vi.fn(),
		saveFeedTypeCalibration: vi.fn(),
		saveFeedTypeCalibrationSeries: vi.fn(),
	},
}));

vi.mock("@/i18n/routing", () => ({
	useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/actions/calibration", () => ({
	runCalibrationTest: actionMocks.runCalibrationTest,
}));
vi.mock("@/lib/actions/feed-profiles", () => ({
	saveFeedTypeCalibration: actionMocks.saveFeedTypeCalibration,
	saveFeedTypeCalibrationSeries: actionMocks.saveFeedTypeCalibrationSeries,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { FeedTypeCalibrationPanel } from "@/components/calibration/FeedTypeCalibrationPanel";
import type {
	CalibrationTestSeriesDto,
	FeedProfileDto,
	FeedTypeCalibrationDto,
} from "@/lib/feeding/profiles";

const DEMO_SAMPLES = [100, 145, 120, 125, 160, 155, 160, 155];

function profileDto(overrides: Partial<FeedProfileDto> = {}): FeedProfileDto {
	return {
		id: "profile-finisher",
		farmId: "farm-1",
		name: "Finisher",
		classification: "finisher",
		minAvgWeightG: 500,
		maxAvgWeightG: null,
		pelletSizeMm: 4,
		description: null,
		archivedAt: null,
		createdAt: "2026-12-01T00:00:00.000Z",
		updatedAt: "2026-12-01T00:00:00.000Z",
		...overrides,
	};
}

function seriesDto(overrides: Partial<CalibrationTestSeriesDto> = {}): CalibrationTestSeriesDto {
	return {
		id: "series-1",
		calibrationRunId: "run-1",
		sampleCount: 8,
		meanGrams: 140,
		medianGrams: 150,
		minGrams: 100,
		maxGrams: 160,
		rangeGrams: 60,
		sampleStdDevGrams: 22.360679774997898,
		meanRateGPerSecond: 14,
		medianRateGPerSecond: 15,
		minRateGPerSecond: 10,
		maxRateGPerSecond: 16,
		sampleStdDevRateGPerSecond: 2.23606797749979,
		plusMinusGrams: 22.360679774997898,
		plusMinusRateGPerSecond: 2.23606797749979,
		plusMinusPctOfMean: 15.971914124998499,
		recommendedRateGPerSecond: 15,
		selectedRateGPerSecond: 15,
		rateStrategy: "median",
		createdAt: "2026-12-15T10:00:00.000Z",
		samples: DEMO_SAMPLES.map((measuredGrams, index) => ({
			index: index + 1,
			measuredGrams,
			rateGPerSecond: measuredGrams / 10,
			deviationGrams: measuredGrams - 140,
			deviationRateGPerSecond: measuredGrams / 10 - 14,
		})),
		...overrides,
	};
}

function calibrationRow(overrides: Partial<FeedTypeCalibrationDto> = {}): FeedTypeCalibrationDto {
	return {
		feedProfileId: "profile-finisher",
		feedType: "Finisher",
		profile: profileDto(),
		status: "calibrated",
		rateGPerSecond: 15.5,
		lastCalibratedAt: "2026-12-15T08:00:00.000Z",
		testDurationMs: 10_000,
		testMeasuredGrams: 155,
		calibratedDeviceCount: 1,
		deviceCount: 1,
		pendingCount: 0,
		latestSeries: null,
		...overrides,
	};
}

function renderPanel(
	overrides: Partial<React.ComponentProps<typeof FeedTypeCalibrationPanel>> = {},
) {
	return render(
		<FeedTypeCalibrationPanel
			rows={[calibrationRow()]}
			devices={[{ id: "device-1", label: "Demo Feeder 2" }]}
			canManage
			canRunTest
			{...overrides}
		/>,
	);
}

function setInput(label: string, value: string) {
	const input = screen.getByLabelText(label);
	fireEvent.change(input, { target: { value } });
}

beforeEach(() => {
	vi.clearAllMocks();
	actionMocks.runCalibrationTest.mockResolvedValue({
		success: true,
		testGrams: 40,
		expectedSeconds: 10,
	});
	actionMocks.saveFeedTypeCalibration.mockResolvedValue({
		success: true,
		feedType: "Finisher",
		rateGPerSecond: 15.5,
	});
	actionMocks.saveFeedTypeCalibrationSeries.mockResolvedValue({
		success: true,
		feedType: "Finisher",
		rateGPerSecond: 15,
	});
});

afterEach(cleanup);

describe("FeedTypeCalibrationPanel — timed series", () => {
	it("records the 8-sample / 10 s demo series, displays statistics and saves the recommended median", async () => {
		renderPanel();

		setInput("Test duration", "10");
		setInput("Sample count", "8");
		DEMO_SAMPLES.forEach((grams, index) => {
			setInput(`Sample ${index + 1}`, String(grams));
		});

		expect(screen.getByText("140 g · 14 g/s")).toBeInTheDocument();
		expect(screen.getByText("150 g · 15 g/s")).toBeInTheDocument();
		expect(screen.getByText("100 g · 10 g/s")).toBeInTheDocument();
		expect(screen.getByText("160 g · 16 g/s")).toBeInTheDocument();
		expect(screen.getByText("60 g · 6 g/s")).toBeInTheDocument();
		expect(screen.getByText("22.36 g · 2.24 g/s")).toBeInTheDocument();
		expect(screen.getByText("± 22.36 g (± 16.0%)")).toBeInTheDocument();
		expect(screen.getByText("± 18.69 g")).toBeInTheDocument();
		expect(screen.getByText("Rate to save: 15 g/s (median)")).toBeInTheDocument();

		// 8 sample rows plus the header row, with deviations around the 140 g mean.
		const rows = screen.getAllByRole("row");
		expect(rows).toHaveLength(9);
		expect(within(rows[1]).getByText("100")).toBeInTheDocument();
		expect(within(rows[1]).getByText("-40")).toBeInTheDocument();
		expect(within(rows[1]).getByText("-4")).toBeInTheDocument();
		expect(within(rows[8]).getByText("155")).toBeInTheDocument();
		expect(within(rows[8]).getByText("15.5")).toBeInTheDocument();
		expect(within(rows[8]).getByText("+15")).toBeInTheDocument();

		const save = screen.getByRole("button", { name: "Save calibration" });
		expect(save).toBeEnabled();
		fireEvent.click(save);

		await waitFor(() => {
			expect(actionMocks.saveFeedTypeCalibrationSeries).toHaveBeenCalledWith({
				feedProfileId: "profile-finisher",
				durationMs: 10_000,
				samples: DEMO_SAMPLES,
				rateStrategy: "median",
				deviceId: "device-1",
			});
		});
		expect(await screen.findByRole("status")).toHaveTextContent(
			"Finisher calibrated at 15 g/s from 8 samples.",
		);
		expect(refresh).toHaveBeenCalled();
	});

	it("lets the operator explicitly choose the mean rate instead of the recommended median", async () => {
		renderPanel();

		setInput("Test duration", "10");
		setInput("Sample count", "8");
		DEMO_SAMPLES.forEach((grams, index) => {
			setInput(`Sample ${index + 1}`, String(grams));
		});

		const meanOption = screen.getByRole("radio", { name: /Mean — 140 g \(14 g\/s\)/ });
		fireEvent.click(meanOption);
		expect(meanOption).toBeChecked();
		expect(screen.getByText("Rate to save: 14 g/s (mean)")).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "Save calibration" }));
		await waitFor(() => {
			expect(actionMocks.saveFeedTypeCalibrationSeries).toHaveBeenCalledWith(
				expect.objectContaining({
					samples: DEMO_SAMPLES,
					rateStrategy: "mean",
					durationMs: 10_000,
				}),
			);
		});
	});

	it("shows the single-sample spread as unavailable and still saves the one-sample rate", async () => {
		renderPanel();
		actionMocks.saveFeedTypeCalibrationSeries.mockResolvedValue({
			success: true,
			feedType: "Finisher",
			rateGPerSecond: 12,
		});

		setInput("Test duration", "10");
		setInput("Sample count", "1");
		setInput("Sample 1", "120");

		expect(screen.getAllByText("Needs at least 2 samples").length).toBeGreaterThan(0);
		expect(screen.getByText("Rate to save: 12 g/s (median)")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Save calibration" })).toBeEnabled();
	});

	it("rejects an out-of-envelope chosen rate and disables saving", () => {
		renderPanel();

		setInput("Test duration", "10");
		setInput("Sample count", "2");
		setInput("Sample 1", "1");
		setInput("Sample 2", "1");

		expect(screen.getByRole("alert")).toHaveTextContent(
			"Chosen rate 0.1 g/s is outside the supported range.",
		);
		expect(screen.getByRole("button", { name: "Save calibration" })).toBeDisabled();
		expect(actionMocks.saveFeedTypeCalibrationSeries).not.toHaveBeenCalled();
	});

	it("validates the sample count bounds and disables saving while the series is incomplete", () => {
		renderPanel();

		setInput("Test duration", "10");
		setInput("Sample count", "21");
		expect(screen.getByRole("alert")).toHaveTextContent("Enter a value from 1 to 20.");
		expect(screen.queryByLabelText("Sample 1")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Save calibration" })).toBeDisabled();

		setInput("Sample count", "2");
		setInput("Sample 1", "150");
		expect(screen.getByRole("button", { name: "Save calibration" })).toBeDisabled();
		expect(
			screen.getByText(
				"Enter the test duration and every sample to calculate the series statistics.",
			),
		).toBeInTheDocument();
	});

	it("renders the persisted latest series with statistics and recorded samples", () => {
		renderPanel({
			rows: [
				calibrationRow({
					latestSeries: seriesDto(),
				}),
			],
		});

		expect(screen.getByText("Latest saved test series")).toBeInTheDocument();
		expect(screen.getByText("8 samples over 10 s · saved median rate")).toBeInTheDocument();
		expect(screen.getByText("15 g/s (median)")).toBeInTheDocument();
		expect(screen.getByText("± 22.36 g (± 16.0%)")).toBeInTheDocument();
		expect(screen.getByText("View recorded samples")).toBeInTheDocument();
	});
});

describe("FeedTypeCalibrationPanel — existing single weighing flow", () => {
	it("keeps saving a single measured output through the original action", async () => {
		renderPanel();

		fireEvent.click(screen.getByRole("button", { name: "Single weighing" }));
		setInput("Test duration", "10");
		setInput("Measured output", "155");

		expect(screen.getByText("Measured rate: 15.5 g/s")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Save calibration" }));

		await waitFor(() => {
			expect(actionMocks.saveFeedTypeCalibration).toHaveBeenCalledWith({
				feedProfileId: "profile-finisher",
				durationMs: 10_000,
				measuredGrams: 155,
				deviceId: "device-1",
			});
		});
		expect(actionMocks.saveFeedTypeCalibrationSeries).not.toHaveBeenCalled();
		expect(await screen.findByRole("status")).toHaveTextContent("Finisher calibrated at 15.5 g/s.");
	});

	it("queues a test dose from either entry method", async () => {
		renderPanel();
		setInput("Test duration", "10");
		fireEvent.click(screen.getByRole("button", { name: "Run test dose" }));

		await waitFor(() => {
			expect(actionMocks.runCalibrationTest).toHaveBeenCalledWith(
				"device-1",
				10,
				expect.any(String),
			);
		});
	});
});
