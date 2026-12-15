import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return { useTranslations: (namespace: string) => createTranslator(namespace) };
});

vi.mock("sonner", () => ({
	toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

const actionMocks = vi.hoisted(() => ({
	setFeedSelectionMode: vi.fn(),
	setManualFeedProfile: vi.fn(),
}));

vi.mock("@/lib/actions/feed-selection", () => ({
	setFeedSelectionMode: actionMocks.setFeedSelectionMode,
	setManualFeedProfile: actionMocks.setManualFeedProfile,
}));

import { FeedSelectionCard } from "@/components/feeding/feed-selection-card";
import { toast } from "sonner";

const PROFILES = [
	{ id: "p-starter", name: "Starter", classification: "Starter" },
	{ id: "p-grower", name: "Grower", classification: "Grower" },
	{ id: "p-finisher", name: "Finisher", classification: "Finisher" },
];

beforeEach(() => {
	vi.clearAllMocks();
	actionMocks.setFeedSelectionMode.mockResolvedValue({ success: true, mode: "manual" });
	actionMocks.setManualFeedProfile.mockResolvedValue({ success: true });
});

describe("FeedSelectionCard (#1046)", () => {
	it("shows the active feed type and its source in automatic mode", () => {
		render(
			<FeedSelectionCard
				deviceId="dev-1"
				mode="automatic"
				feedProfileId={null}
				profiles={PROFILES}
				active={{
					feedProfileId: "p-grower",
					label: "Grower",
					source: "growth",
					advisory: true,
				}}
				recommendedLabel="Grower"
			/>,
		);

		expect(screen.getByText("Active feed type")).toBeTruthy();
		expect(screen.getByText("Grower")).toBeTruthy();
		expect(screen.getAllByText("Recommended from the latest growth sample").length).toBeGreaterThan(
			0,
		);
		expect(screen.getByRole("radio", { name: /Automatic/ })).toBeChecked();
		// The profile picker is only offered in manual mode.
		expect(screen.queryByRole("combobox")).toBeNull();
	});

	it("toggles to manual mode through the server action", async () => {
		render(
			<FeedSelectionCard
				deviceId="dev-1"
				mode="automatic"
				feedProfileId={null}
				profiles={PROFILES}
				active={{
					feedProfileId: "p-grower",
					label: "Grower",
					source: "growth",
					advisory: true,
				}}
			/>,
		);

		fireEvent.click(screen.getByRole("radio", { name: /Manual/ }));
		await waitFor(() => {
			expect(actionMocks.setFeedSelectionMode).toHaveBeenCalledWith("dev-1", "manual");
		});
		expect(screen.getByRole("combobox")).toBeTruthy();
	});

	it("reverts the toggle and reports the error when the action refuses", async () => {
		actionMocks.setFeedSelectionMode.mockResolvedValueOnce({
			success: false,
			error: "Device not found or access denied",
		});
		render(
			<FeedSelectionCard
				deviceId="dev-1"
				mode="automatic"
				feedProfileId={null}
				profiles={PROFILES}
				active={{
					feedProfileId: "p-grower",
					label: "Grower",
					source: "growth",
					advisory: true,
				}}
			/>,
		);

		fireEvent.click(screen.getByRole("radio", { name: /Manual/ }));
		await waitFor(() => {
			expect(toast.error).toHaveBeenCalledWith("Device not found or access denied");
		});
		expect(screen.getByRole("radio", { name: /Automatic/ })).toBeChecked();
	});

	it("records the farmer's manual feed type pick", async () => {
		render(
			<FeedSelectionCard
				deviceId="dev-1"
				mode="manual"
				feedProfileId="p-grower"
				profiles={PROFILES}
				active={{
					feedProfileId: "p-grower",
					label: "Grower",
					source: "manual",
					advisory: false,
				}}
			/>,
		);

		const select = screen.getByRole("combobox");
		expect((select as HTMLSelectElement).value).toBe("p-grower");
		fireEvent.change(select, { target: { value: "p-finisher" } });

		await waitFor(() => {
			expect(actionMocks.setManualFeedProfile).toHaveBeenCalledWith("dev-1", "p-finisher");
		});
	});

	it("disables both controls when the farmer cannot manage schedules", () => {
		render(
			<FeedSelectionCard
				deviceId="dev-1"
				canWrite={false}
				mode="manual"
				feedProfileId="p-grower"
				profiles={PROFILES}
				active={{
					feedProfileId: "p-grower",
					label: "Grower",
					source: "manual",
					advisory: false,
				}}
			/>,
		);
		expect(screen.getByRole("combobox")).toBeDisabled();
		expect(screen.getByRole("radio", { name: /Automatic/ })).toBeDisabled();
	});
});
