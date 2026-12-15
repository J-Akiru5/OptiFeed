import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return { useTranslations: (namespace: string) => createTranslator(namespace) };
});

vi.mock("sonner", () => ({
	toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/lib/pwa/use-feed-guard", () => ({
	useFeedCommandGuard: () => ({ online: true, reason: undefined, blockIfOffline: () => false }),
}));

const actionMocks = vi.hoisted(() => ({
	dispenseAllFeed: vi.fn(),
	getDispenseAllPreview: vi.fn(),
	getFeedRequestState: vi.fn(),
	cancelPendingFeedRequest: vi.fn(),
}));

vi.mock("@/lib/actions/feed-selection", () => actionMocks);

import { DispenseAllButton } from "@/components/feeding/dispense-all-button";
import { toast } from "sonner";

beforeEach(() => {
	vi.clearAllMocks();
	actionMocks.getDispenseAllPreview.mockResolvedValue({
		success: true,
		grams: 1_200,
		hopperEmpty: false,
		limitG: 2_000,
		empty: false,
	});
	actionMocks.dispenseAllFeed.mockResolvedValue({
		success: true,
		requestId: "req-1",
		grams: 1_200,
	});
	actionMocks.getFeedRequestState.mockResolvedValue({ success: true, state: "pending" });
	actionMocks.cancelPendingFeedRequest.mockResolvedValue({ success: true });
});

afterEach(() => {
	vi.useRealTimers();
});

describe("DispenseAllButton (#1046)", () => {
	it("shows the feed type and previews the amount before dispensing", async () => {
		render(
			<DispenseAllButton deviceId="dev-1" hopperLevelPercent={40} activeFeedTypeName="Grower" />,
		);

		expect(screen.getByText("Feed type: Grower")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: /Dispense All/ }));

		await waitFor(() => {
			expect(actionMocks.getDispenseAllPreview).toHaveBeenCalledWith("dev-1");
		});
		expect(screen.getByRole("dialog")).toBeTruthy();
		expect(screen.getByText("Up to 1200 g will be dispensed.")).toBeTruthy();
		expect(screen.getAllByText("Feed type: Grower").length).toBeGreaterThanOrEqual(2);
		expect(actionMocks.dispenseAllFeed).not.toHaveBeenCalled();
	});

	it("disables the confirmation when the hopper is empty", async () => {
		render(<DispenseAllButton deviceId="dev-1" hopperLevelPercent={0} />);

		expect(screen.getByText(/hopper is empty/i)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: /Dispense All/ }));
		await waitFor(() => {
			expect(screen.getByRole("dialog")).toBeTruthy();
		});
		expect(screen.getByRole("button", { name: "Dispense all" })).toBeDisabled();
		expect(actionMocks.dispenseAllFeed).not.toHaveBeenCalled();
	});

	it("queues once and blocks a second trigger while pending", async () => {
		render(<DispenseAllButton deviceId="dev-1" hopperLevelPercent={40} />);
		fireEvent.click(screen.getByRole("button", { name: /Dispense All/ }));
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Dispense all" })).toBeTruthy();
		});

		fireEvent.click(screen.getByRole("button", { name: "Dispense all" }));

		await waitFor(() => {
			expect(actionMocks.dispenseAllFeed).toHaveBeenCalledTimes(1);
		});
		await waitFor(() => {
			expect(screen.getByRole("button", { name: /Queued/ })).toBeDisabled();
		});
		// The queued button ignores further taps.
		fireEvent.click(screen.getByRole("button", { name: /Queued/ }));
		expect(actionMocks.dispenseAllFeed).toHaveBeenCalledTimes(1);
		expect(toast.success).toHaveBeenCalled();
	});

	it("surfaces a server refusal and lets the farmer retry", async () => {
		actionMocks.dispenseAllFeed.mockResolvedValueOnce({
			success: false,
			error: "The hopper is empty — refill it before dispensing all feed.",
		});
		render(<DispenseAllButton deviceId="dev-1" hopperLevelPercent={40} />);
		fireEvent.click(screen.getByRole("button", { name: /Dispense All/ }));
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Dispense all" })).toBeTruthy();
		});
		fireEvent.click(screen.getByRole("button", { name: "Dispense all" }));

		await waitFor(() => {
			expect(screen.getByRole("alert").textContent).toMatch(/hopper is empty/i);
		});
		expect(screen.getByRole("button", { name: /retry/i })).toBeEnabled();
	});

	it("polls the request through dispensing to completed", async () => {
		vi.useFakeTimers();
		actionMocks.getFeedRequestState
			.mockResolvedValueOnce({ success: true, state: "dispatched" })
			.mockResolvedValueOnce({ success: true, state: "completed" });

		render(<DispenseAllButton deviceId="dev-1" hopperLevelPercent={40} />);
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: /Dispense All/ }));
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Dispense all" }));
		});
		expect(screen.getByRole("button", { name: /Queued/ })).toBeTruthy();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(3_000);
		});
		expect(screen.getByRole("button", { name: /Dispensing/ })).toBeTruthy();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(3_000);
		});
		expect(screen.getByRole("button", { name: "Dispensed" })).toBeTruthy();
		expect(screen.getByText("Dispense All finished.")).toBeTruthy();
	});

	it("lets the farmer stop a request that is still queued", async () => {
		render(<DispenseAllButton deviceId="dev-1" hopperLevelPercent={40} />);
		fireEvent.click(screen.getByRole("button", { name: /Dispense All/ }));
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Dispense all" })).toBeTruthy();
		});
		fireEvent.click(screen.getByRole("button", { name: "Dispense all" }));
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
		});

		fireEvent.click(screen.getByRole("button", { name: "Stop" }));
		await waitFor(() => {
			expect(actionMocks.cancelPendingFeedRequest).toHaveBeenCalledWith("req-1");
		});
		await waitFor(() => {
			expect(screen.getByRole("button", { name: "Cancelled" })).toBeTruthy();
		});
	});

	it("disables the button when the farmer cannot control the feeder", () => {
		render(<DispenseAllButton deviceId="dev-1" canWrite={false} hopperLevelPercent={40} />);
		expect(screen.getByRole("button", { name: /Dispense All/ })).toBeDisabled();
	});
});
