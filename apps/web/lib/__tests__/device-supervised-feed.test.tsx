import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return { useTranslations: (namespace: string) => createTranslator(namespace) };
});

vi.mock("sonner", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));

const actionMocks = vi.hoisted(() => ({ requestSupervisedFeed: vi.fn() }));

vi.mock("@/lib/actions/device-safety", () => ({
	requestSupervisedFeed: actionMocks.requestSupervisedFeed,
}));

import { DeviceSupervisedFeed } from "@/components/device-supervised-feed";
import { toast } from "sonner";

function renderCard(overrides: Partial<Parameters<typeof DeviceSupervisedFeed>[0]> = {}) {
	return render(
		<DeviceSupervisedFeed
			deviceId="dev-1"
			tripReason="panic"
			remainingS={1800}
			defaultGrams={50}
			{...overrides}
		/>,
	);
}

describe("DeviceSupervisedFeed", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("renders nothing without control_feeder", () => {
		const { container } = renderCard({ canWrite: false });
		expect(container).toBeEmptyDOMElement();
	});

	it("shows the trip reason, the remaining quiet time and the single-dose warning", () => {
		renderCard();

		expect(screen.getByTestId("device-supervised-feed")).toBeInTheDocument();
		expect(screen.getByText("panic")).toBeInTheDocument();
		expect(screen.getByText("30 min")).toBeInTheDocument();
		expect(screen.getByText(/single capped dose/i)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Feed now (supervised)" })).toBeInTheDocument();
	});

	it("opens a confirmation dialog with the safe-mode warning and the default dose", () => {
		renderCard();

		fireEvent.click(screen.getByRole("button", { name: "Feed now (supervised)" }));

		expect(screen.getByRole("dialog")).toBeInTheDocument();
		expect(screen.getByText(/Safe mode stays on/i)).toBeInTheDocument();
		expect(screen.getByText(/remain blocked/i)).toBeInTheDocument();
		expect(screen.getByLabelText("Dose (grams)")).toHaveValue(50);
		expect(screen.getByRole("button", { name: "Send supervised dose" })).toBeDisabled();
	});

	it("requires a reason and sends the clamped dose with the trimmed reason", async () => {
		actionMocks.requestSupervisedFeed.mockResolvedValue({
			success: true,
			requestId: "req-1",
			grams: 100,
		});
		renderCard();

		fireEvent.click(screen.getByRole("button", { name: "Feed now (supervised)" }));
		fireEvent.change(screen.getByLabelText("Dose (grams)"), { target: { value: "500" } });
		fireEvent.change(screen.getByLabelText("Reason (required)"), {
			target: { value: "  Checking the auger after a panic reboot  " },
		});

		const confirm = screen.getByRole("button", { name: "Send supervised dose" });
		expect(confirm).toBeEnabled();
		fireEvent.click(confirm);

		await waitFor(() => {
			expect(actionMocks.requestSupervisedFeed).toHaveBeenCalledWith(
				"dev-1",
				100,
				"Checking the auger after a panic reboot",
			);
		});
		// The UI caps at 100 g; the action re-caps server-side.
		// The server clamps to 100 g; the confirmation quotes what it queued.
		await waitFor(() => {
			expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("100 g"));
		});
		expect(screen.getByText(/Supervised dose queued: 100 g/)).toBeInTheDocument();
	});

	it("shows a short-reason error and keeps the confirm button disabled", () => {
		renderCard();

		fireEvent.click(screen.getByRole("button", { name: "Feed now (supervised)" }));
		fireEvent.change(screen.getByLabelText("Reason (required)"), {
			target: { value: "short" },
		});

		expect(screen.getByText("At least 10 characters.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Send supervised dose" })).toBeDisabled();
	});

	it("surfaces a server refusal and keeps the dialog open", async () => {
		actionMocks.requestSupervisedFeed.mockResolvedValue({
			success: false,
			error: "Safe mode is not active for this unit.",
		});
		renderCard();

		fireEvent.click(screen.getByRole("button", { name: "Feed now (supervised)" }));
		fireEvent.change(screen.getByLabelText("Reason (required)"), {
			target: { value: "Checking the auger after a panic reboot" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Send supervised dose" }));

		await waitFor(() => {
			expect(screen.getByRole("alert")).toHaveTextContent("Safe mode is not active");
		});
		expect(screen.getByRole("dialog")).toBeInTheDocument();
	});
});
