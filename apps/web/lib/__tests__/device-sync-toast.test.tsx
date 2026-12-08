import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * "Sync Now" used to report its result only as a small inline line under the
 * button, easy to miss after the ~20 s device poll. Every action on the hardware
 * page now raises a toast too, and the inline line stays as the detailed status.
 *
 * All server actions are mocked; this test never touches the network or Prisma.
 */

const mocks = vi.hoisted(() => ({
	toastSuccess: vi.fn(),
	toastError: vi.fn(),
	refresh: vi.fn(),
	requestDeviceSync: vi.fn(),
	getDeviceSyncStatus: vi.fn(),
}));

vi.mock("sonner", () => ({
	toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return {
		useTranslations: (namespace: string) => createTranslator(namespace),
		useLocale: () => "en",
	};
});

// The control's router is the i18n wrapper; neither it nor next/navigation
// should be loaded for this interaction test.
vi.mock("@/i18n/routing", () => ({
	useRouter: () => ({ refresh: mocks.refresh, push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("next/navigation", () => ({
	useRouter: () => ({ refresh: mocks.refresh, push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/lib/actions/energy", () => ({
	requestDeviceSync: mocks.requestDeviceSync,
	getDeviceSyncStatus: mocks.getDeviceSyncStatus,
}));

import { DeviceSyncControl } from "@/components/device-sync-control";

const SYNC_COMPLETE = "Device synced; readings refreshed.";
const SYNC_FAILED = "Sync failed. Try again.";
const SYNC_NO_RESPONSE = "No reply. Showing last readings and timestamps.";

/**
 * Click the control and let the request action settle, so the first 1 s poll
 * timer is registered before the test advances the clock.
 */
async function clickSyncNow() {
	fireEvent.click(screen.getByRole("button", { name: /Sync Now/ }));
	await act(async () => {
		await vi.advanceTimersByTimeAsync(0);
	});
}

/** One poll tick: the wait(1000) resolves and the status action is called. */
async function advancePoll(ms = 1000) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.clearAllMocks();
	mocks.requestDeviceSync.mockResolvedValue({ success: true, requestId: "sync-1" });
	mocks.getDeviceSyncStatus.mockResolvedValue({ success: true, state: "synced" });
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("Sync Now toasts", () => {
	it("confirms a completed sync and keeps the inline status", async () => {
		render(<DeviceSyncControl deviceId="device-1" canSync />);

		await clickSyncNow();
		await advancePoll();

		expect(mocks.getDeviceSyncStatus).toHaveBeenCalledWith("device-1", "sync-1");
		expect(mocks.toastSuccess).toHaveBeenCalledWith(SYNC_COMPLETE);
		expect(mocks.toastError).not.toHaveBeenCalled();
		expect(screen.getByRole("status")).toHaveTextContent(SYNC_COMPLETE);
		expect(mocks.refresh).toHaveBeenCalled();
	});

	it("toasts the action error when the sync request is refused", async () => {
		mocks.requestDeviceSync.mockResolvedValue({
			success: false,
			error: "Device is not approved",
		});

		render(<DeviceSyncControl deviceId="device-1" canSync />);
		await clickSyncNow();

		expect(mocks.toastError).toHaveBeenCalledWith("Device is not approved");
		expect(mocks.toastSuccess).not.toHaveBeenCalled();
		expect(screen.getByRole("alert")).toHaveTextContent(SYNC_FAILED);
		expect(mocks.getDeviceSyncStatus).not.toHaveBeenCalled();
	});

	it("toasts the action error when the status poll is refused", async () => {
		mocks.getDeviceSyncStatus.mockResolvedValue({
			success: false,
			error: "Sync request not found",
		});

		render(<DeviceSyncControl deviceId="device-1" canSync />);
		await clickSyncNow();
		await advancePoll();

		expect(mocks.toastError).toHaveBeenCalledWith("Sync request not found");
		expect(screen.getByRole("alert")).toHaveTextContent(SYNC_FAILED);
	});

	it("toasts a timeout when the device never acknowledges the sync", async () => {
		mocks.getDeviceSyncStatus.mockResolvedValue({ success: true, state: "waiting" });

		render(<DeviceSyncControl deviceId="device-1" canSync />);
		await clickSyncNow();
		for (let attempt = 0; attempt < 20; attempt += 1) {
			await advancePoll();
		}

		expect(mocks.getDeviceSyncStatus).toHaveBeenCalledTimes(20);
		expect(mocks.toastError).toHaveBeenCalledWith(SYNC_NO_RESPONSE);
		expect(screen.getByRole("alert")).toHaveTextContent(SYNC_NO_RESPONSE);
	});

	it("toasts a generic failure when the action throws", async () => {
		mocks.requestDeviceSync.mockRejectedValue(new Error("network down"));

		render(<DeviceSyncControl deviceId="device-1" canSync />);
		await clickSyncNow();

		expect(mocks.toastError).toHaveBeenCalledWith(SYNC_FAILED);
		expect(screen.getByRole("alert")).toHaveTextContent(SYNC_FAILED);
	});

	it("explains the greyed-out button when the role cannot sync", () => {
		render(<DeviceSyncControl deviceId="device-1" canSync={false} />);

		const button = screen.getByRole("button", { name: /Sync Now/ });
		expect(button).toBeDisabled();
		expect(button).toHaveAttribute("aria-describedby", "device-sync-unavailable");
		expect(screen.getByText(/cannot sync this device/i)).toHaveAttribute(
			"id",
			"device-sync-unavailable",
		);
		expect(mocks.requestDeviceSync).not.toHaveBeenCalled();
	});
});
