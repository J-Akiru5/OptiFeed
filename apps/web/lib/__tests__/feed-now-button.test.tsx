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

vi.mock("@/lib/pwa/use-online-status", () => ({
	useOnlineStatus: () => true,
}));

vi.mock("@/i18n/routing", () => ({
	Link: ({ href, children }: { href: string; children: ReactNode }) => (
		<a href={href}>{children}</a>
	),
}));

const actionMocks = vi.hoisted(() => ({ requestFeed: vi.fn() }));

vi.mock("@/lib/actions/energy", () => ({
	requestFeed: actionMocks.requestFeed,
}));

import { FeedNowButton } from "@/components/FeedNowButton";
import { toast } from "sonner";

describe("FeedNowButton", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("sends the scheduled dose with no daily ceiling hint", async () => {
		actionMocks.requestFeed.mockResolvedValue({ success: true });

		render(<FeedNowButton deviceId="device-1" nextFeedingVolume="150g" label="Feed Now" />);

		fireEvent.click(screen.getByRole("button", { name: "Feed Now" }));
		expect(screen.queryByTestId("feed-now-limit-hint")).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Yes, Dispense Now" }));

		await waitFor(() => {
			expect(actionMocks.requestFeed).toHaveBeenCalledWith("device-1", 150);
		});
	});

	it("sends a dose above 1,000 g unchanged", async () => {
		actionMocks.requestFeed.mockResolvedValue({ success: true });

		render(<FeedNowButton deviceId="device-1" nextFeedingVolume="1500g" label="Feed Now" />);

		fireEvent.click(screen.getByRole("button", { name: "Feed Now" }));
		fireEvent.click(screen.getByRole("button", { name: "Yes, Dispense Now" }));

		await waitFor(() => {
			expect(actionMocks.requestFeed).toHaveBeenCalledWith("device-1", 1500);
		});
		expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("Feed request sent"));
	});
});
