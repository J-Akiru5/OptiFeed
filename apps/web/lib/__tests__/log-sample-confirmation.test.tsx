import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #3 objective — a dose only changes from a measurement staff vouch for.
 *
 * Three things are pinned here:
 *
 * - **the gate**: the save button stays disabled until the confirmation box is
 *   ticked, and a programmatic submit without it is refused instead of
 *   applying a dose, so it cannot be bypassed from the keyboard or a script.
 * - **the request**: `confirmed=true` travels in the same FormData as the
 *   measurements it vouches for.
 * - **the outcome**: every `skippedReason` gets its own sentence, an unknown
 *   reason falls back to the generic line, and the result is announced through
 *   a live region instead of appearing silently.
 */

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return {
		useTranslations: (namespace: string) => createTranslator(namespace),
		useLocale: () => "en",
	};
});

vi.mock("@/i18n/routing", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const { saveBiomassLog, enqueueBiomassSample, newClientEventId } = vi.hoisted(() => ({
	saveBiomassLog: vi.fn(),
	enqueueBiomassSample: vi.fn(async () => true),
	newClientEventId: vi.fn(() => "event-1"),
}));

vi.mock("@/lib/actions/biomass", () => ({ saveBiomassLog }));
vi.mock("@/lib/offline/outbox", () => ({ enqueueBiomassSample, newClientEventId }));
vi.mock("@/lib/pwa/use-online-status", () => ({ useOnlineStatus: () => true }));
vi.mock("@/components/mobile/form-actions", () => ({ mobileStickyActions: "" }));

import { LogSampleForm } from "@/components/LogSampleForm";
import { createTranslator } from "./helpers/messages";

const tLog = createTranslator("dashboard.logSample");
const tBtn = createTranslator("button");

function renderForm() {
	return render(
		<LogSampleForm pondId="pond-1" feedingRatePct={3} feedsPerDay={3} population={5000} />,
	);
}

function fillAverageSample() {
	fireEvent.change(screen.getByLabelText(tLog("weightInputLabel")), { target: { value: "220" } });
	fireEvent.change(screen.getByLabelText(tLog("lengthLabel")), { target: { value: "24" } });
}

function checkbox() {
	return screen.getByLabelText(tLog("confirmCheckbox"));
}

function saveButton() {
	return screen.getByRole("button", { name: tBtn("saveSample") });
}

function confirmMeasurements() {
	fireEvent.click(checkbox());
}

function submit() {
	confirmMeasurements();
	fireEvent.click(saveButton());
}

beforeEach(() => {
	saveBiomassLog.mockResolvedValue({ success: true, applied: true, gramsPerFeeding: 30 });
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe("biomass sample confirmation gate (#3 objective)", () => {
	it("blocks the save button until the measurements are confirmed", () => {
		renderForm();
		fillAverageSample();

		expect(saveButton()).toBeDisabled();

		confirmMeasurements();
		expect(saveButton()).toBeEnabled();

		fireEvent.click(checkbox());
		expect(saveButton()).toBeDisabled();
	});

	it("names the checkbox and describes its effect for assistive tech", () => {
		renderForm();

		expect(checkbox()).toHaveAccessibleName(tLog("confirmCheckbox"));
		expect(checkbox()).toHaveAccessibleDescription(tLog("confirmExplainPending"));

		fillAverageSample();
		expect(checkbox()).toHaveAccessibleDescription(expect.stringContaining("g per feeding"));
	});

	it("explains the dose the save will apply before it happens", () => {
		renderForm();

		// Nothing measured yet: say the volume will be recalculated rather than
		// inventing a number.
		expect(screen.getByText(tLog("confirmExplainPending"))).toBeInTheDocument();

		fillAverageSample();

		const explanation = checkbox().getAttribute("aria-describedby");
		expect(explanation).toBeTruthy();
		const text = document.getElementById(explanation as string)?.textContent ?? "";
		expect(text).toMatch(/^On save, the device schedule will be set to [\d.,]+g per feeding/);
		expect(text).toContain("g per day)");
	});

	it("sends confirmed=true with the sample it vouches for", async () => {
		renderForm();
		fillAverageSample();
		submit();

		expect(
			await screen.findByText(tLog("resultApplied", { grams: "30.00", daily: "—" })),
		).toBeInTheDocument();
		const formData = saveBiomassLog.mock.calls[0][0] as FormData;
		expect(formData.get("confirmed")).toBe("true");
		expect(formData.get("pondId")).toBe("pond-1");
	});

	it("refuses a submit that bypasses the checkbox", () => {
		renderForm();
		fillAverageSample();

		const form = saveButton().closest("form");
		if (!form) throw new Error("form not found");
		fireEvent.submit(form);

		expect(screen.getByRole("alert")).toHaveTextContent(tLog("errorConfirmation"));
		expect(saveBiomassLog).not.toHaveBeenCalled();
		expect(enqueueBiomassSample).not.toHaveBeenCalled();
	});

	it("reports a server-side confirmation requirement inline, not as a save failure", async () => {
		saveBiomassLog.mockResolvedValue({ success: false, error: "confirmationRequired" });
		renderForm();
		fillAverageSample();
		submit();

		expect(await screen.findByRole("alert")).toHaveTextContent(tLog("errorConfirmation"));
		expect(screen.queryByText(tLog("errorSaveFailed"))).not.toBeInTheDocument();
		expect(screen.queryByText(tLog("resultSkippedTitle"))).not.toBeInTheDocument();
	});
});

const SKIPPED_REASONS: Array<[string, string]> = [
	["population", "skippedPopulation"],
	["daily_cap", "skippedDailyCap"],
	["relay_window", "skippedRelayWindow"],
	["deviation", "skippedDeviation"],
	["no_device", "skippedNoDevice"],
	["config", "skippedConfig"],
	["target_plan_window", "skippedTargetPlanWindow"],
];

describe("biomass save outcome (#3 objective)", () => {
	it.each(SKIPPED_REASONS)("renders its own message for %s", async (reason, key) => {
		saveBiomassLog.mockResolvedValue({
			success: true,
			applied: false,
			skippedReason: reason,
			gramsPerFeeding: 30,
			dailyFeedG: 90,
		});
		renderForm();
		fillAverageSample();
		submit();

		const status = await screen.findByRole("status");
		expect(status).toHaveTextContent(tLog("resultSkippedTitle"));
		expect(status).toHaveTextContent(tLog(key));
		// The device schedule did not change, so no dose headline.
		expect(screen.queryByText(tLog("feedPerFeeding"))).not.toBeInTheDocument();
		// And no other reason's sentence leaked in.
		for (const [, otherKey] of SKIPPED_REASONS) {
			if (otherKey === key) continue;
			expect(status).not.toHaveTextContent(tLog(otherKey));
		}
	});

	it("falls back to the generic line for a reason it does not know", async () => {
		saveBiomassLog.mockResolvedValue({
			success: true,
			applied: false,
			skippedReason: "something_new",
		});
		renderForm();
		fillAverageSample();
		submit();

		const status = await screen.findByRole("status");
		expect(status).toHaveTextContent(tLog("skippedOther"));
	});

	it("does not claim a change when applied is false without a reason", async () => {
		saveBiomassLog.mockResolvedValue({
			success: true,
			applied: false,
			gramsPerFeeding: 30,
			dailyFeedG: 90,
		});
		renderForm();
		fillAverageSample();
		submit();

		const status = await screen.findByRole("status");
		expect(status).toHaveTextContent(tLog("resultUnchangedTitle"));
		expect(status).toHaveTextContent(tLog("statusUnchanged", { current: "30.00" }));
	});

	it("announces an applied dose with its per-feeding and daily amounts", async () => {
		saveBiomassLog.mockResolvedValue({
			success: true,
			applied: true,
			gramsPerFeeding: 32.5,
			dailyFeedG: 97.5,
		});
		renderForm();
		fillAverageSample();
		submit();

		const status = await screen.findByRole("status");
		expect(status).toHaveTextContent(tLog("resultApplied", { grams: "32.50", daily: "97.50" }));
	});
});
