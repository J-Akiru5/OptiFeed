import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return { useTranslations: (namespace: string) => createTranslator(namespace) };
});

vi.mock("sonner", () => ({
	toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock("@/i18n/routing", () => ({
	Link: ({ href, children }: { href: string; children: ReactNode }) => (
		<a href={href}>{children}</a>
	),
}));

vi.mock("@/lib/pwa/use-feed-guard", () => ({
	useFeedCommandGuard: () => ({ online: true, reason: undefined, blockIfOffline: () => false }),
}));

const actionMocks = vi.hoisted(() => ({ requestFeed: vi.fn() }));

vi.mock("@/lib/actions/energy", () => ({
	requestFeed: actionMocks.requestFeed,
}));

vi.mock("@/lib/actions/feed-selection", () => ({
	dispenseAllFeed: vi.fn(),
	getDispenseAllPreview: vi.fn(),
	getFeedRequestState: vi.fn(),
	cancelPendingFeedRequest: vi.fn(),
	setFeedSelectionMode: vi.fn(),
	setManualFeedProfile: vi.fn(),
}));

import { EnergyControllerCard } from "@/components/EnergyControllerCard";
import { createTranslator } from "./helpers/messages";

const tLimit = createTranslator("dashboard.feedNowModal");

const baseProps = {
	deviceId: "device-1",
	label: "Feeder 1",
	mac: "AA:BB:CC:DD:EE:FF",
	rtcOk: true,
	feederActive: false,
	gramsPerFeeding: 1500,
	gramsPerSecond: 4,
	lastSeenAt: new Date(),
	isOffline: false,
	canWrite: true,
};

describe("EnergyControllerCard Feed Now input", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("defaults the input to the scheduled dose with the sanity bound as max", () => {
		render(<EnergyControllerCard {...baseProps} />);

		const input = screen.getByLabelText("Feed Amount (grams)");
		expect(input).toHaveAttribute("max", "5000");
		expect(input).toHaveValue(1500);
		expect(screen.queryByTestId("feed-now-limit-hint")).not.toBeInTheDocument();
	});

	it("sends a dose above 1,000 g unchanged without a daily ceiling", async () => {
		actionMocks.requestFeed.mockResolvedValue({ success: true });

		render(<EnergyControllerCard {...baseProps} />);
		fireEvent.click(screen.getByRole("button", { name: /Feed Now/ }));

		// #749: the first click only opens the confirmation; nothing is sent yet.
		expect(actionMocks.requestFeed).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Send 1500g" }));

		await waitFor(() => {
			expect(actionMocks.requestFeed).toHaveBeenCalledWith("device-1", 1500);
		});
	});

	it("cancels the confirmation on Escape without sending", () => {
		render(<EnergyControllerCard {...baseProps} />);

		fireEvent.click(screen.getByRole("button", { name: /Feed Now/ }));
		fireEvent.keyDown(window, { key: "Escape" });

		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(actionMocks.requestFeed).not.toHaveBeenCalled();
	});

	it("disables Feed Now and explains why on a fallow pond", () => {
		render(<EnergyControllerCard {...baseProps} isFallow />);

		expect(screen.getByRole("button", { name: /Feed Now/ })).toBeDisabled();
		expect(screen.getByText(tLimit("fallowWarning"))).toBeInTheDocument();
	});

	it("sends a manually typed amount inside the request sanity bound", async () => {
		actionMocks.requestFeed.mockResolvedValue({ success: true });

		render(<EnergyControllerCard {...baseProps} />);
		fireEvent.change(screen.getByLabelText("Feed Amount (grams)"), {
			target: { value: "4900" },
		});
		fireEvent.click(screen.getByRole("button", { name: /Feed Now/ }));
		fireEvent.click(screen.getByRole("button", { name: "Send 4900g" }));

		await waitFor(() => {
			expect(actionMocks.requestFeed).toHaveBeenCalledWith("device-1", 4900);
		});
	});
});
