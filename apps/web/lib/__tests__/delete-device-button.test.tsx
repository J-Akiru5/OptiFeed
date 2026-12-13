import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Keyboard and copy contract of the remove-feeder confirmation.
 *
 * The dialog is the only place a feeder can be removed, so it has to be usable
 * from the keyboard and it has to say what is about to happen. These tests pin
 * the pieces a screenshot cannot: the dialog role/label, focus moving into the
 * panel, Escape closing it, Tab staying inside it, the copy coming from the
 * catalogue rather than a hard-coded string, and the second confirmation when
 * the unit is the only feeder on its pond.
 */

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return { useTranslations: (namespace: string) => createTranslator(namespace) };
});

vi.mock("@/i18n/routing", () => ({
	useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/lib/actions/admin-devices", () => ({ removeTenantDevice: vi.fn() }));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { DeleteDeviceButton } from "@/components/admin/delete-device-button";
import { removeTenantDevice } from "@/lib/actions/admin-devices";

const removeDevice = vi.mocked(removeTenantDevice);

function focusablesIn(panel: HTMLElement): HTMLElement[] {
	return Array.from(
		panel.querySelectorAll<HTMLElement>(
			'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
		),
	);
}

function openDialog(props?: { pondName?: string | null }) {
	render(
		<DeleteDeviceButton
			deviceId="device-a-2"
			deviceLabel="Feeder A Two"
			pondName={props?.pondName === undefined ? "Pond A Two" : props.pondName}
		/>,
	);
	const trigger = screen.getByRole("button", { name: "Remove Feeder A Two" });
	// A real click focuses the trigger first; jsdom does not. The hook restores
	// whatever held focus on open, so this is what makes the focus-return
	// assertion describe the browser rather than the test double.
	trigger.focus();
	fireEvent.click(trigger);
	return { trigger, panel: screen.getByRole("dialog") };
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe("remove-feeder confirmation dialog", () => {
	it("is a labelled modal that moves focus inside", () => {
		const { panel } = openDialog();

		expect(panel.getAttribute("aria-modal")).toBe("true");
		expect(panel).toHaveAccessibleName("Remove Feeder A Two?");
		expect(panel.contains(document.activeElement)).toBe(true);
	});

	it("names the pond and states that the token is revoked and history kept", () => {
		const { panel } = openDialog();

		expect(panel.textContent).toContain("Pond A Two");
		expect(panel.textContent).toContain("device token is revoked");
		expect(panel.textContent).toContain("Feeding history is kept");
		// No raw catalogue key leaked, which is what a missing translation looks like.
		expect(panel.textContent).not.toContain("dashboard.adminDevices.");
	});

	it("falls back to the unassigned wording when the pond is unknown", () => {
		const { panel } = openDialog({ pondName: null });

		expect(panel.textContent).toContain("Unassigned");
	});

	it("closes on Escape and returns focus to the trigger", () => {
		const { trigger, panel } = openDialog();

		fireEvent.keyDown(window, { key: "Escape" });

		expect(screen.queryByRole("dialog")).toBeNull();
		expect(document.activeElement).toBe(trigger);
		expect(panel.isConnected).toBe(false);
	});

	it("keeps Tab inside the panel", () => {
		const { panel } = openDialog();
		const controls = focusablesIn(panel);
		expect(controls.length).toBeGreaterThan(1);

		const last = controls[controls.length - 1];
		last.focus();
		fireEvent.keyDown(window, { key: "Tab" });

		expect(panel.contains(document.activeElement)).toBe(true);
		expect(document.activeElement).toBe(controls[0]);
	});

	it("cancels without calling the server", () => {
		const { panel } = openDialog();

		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

		expect(screen.queryByRole("dialog")).toBeNull();
		expect(panel.isConnected).toBe(false);
		expect(removeDevice).not.toHaveBeenCalled();
	});
});

describe("the only feeder on a pond needs a second confirmation", () => {
	it("escalates instead of removing when the server asks", async () => {
		removeDevice.mockResolvedValueOnce({
			success: false,
			error: "This is the only feeder on its pond.",
			code: "only_device_on_pond",
		});

		openDialog();
		fireEvent.click(screen.getByRole("button", { name: "Remove feeder" }));

		await waitFor(() => {
			expect(screen.getByRole("dialog")).toHaveAccessibleName(
				"This is the only feeder on the pond",
			);
		});
		expect(removeDevice).toHaveBeenCalledWith("device-a-2", {});

		removeDevice.mockResolvedValueOnce({ success: true });
		// The confirm button is disabled while the first request is in flight;
		// wait for it to settle so the click is not swallowed.
		const escalate = screen.getByRole("button", { name: "Remove anyway" });
		await waitFor(() => expect(escalate).toBeEnabled());
		fireEvent.click(escalate);

		await waitFor(() => {
			expect(removeDevice).toHaveBeenLastCalledWith("device-a-2", { confirmOnlyDevice: true });
		});
	});
});
