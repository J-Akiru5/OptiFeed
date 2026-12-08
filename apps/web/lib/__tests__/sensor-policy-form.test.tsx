import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Expected-sensor policy form (owner requirement).
 *
 * Two switches decide whether a missing probe/sensor is a fault. The form must
 * send the pair as booleans, show the "intentionally unplugged" wording while a
 * switch is off, and never present a failed save as applied.
 */

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return {
		useTranslations: (namespace: string) => createTranslator(namespace),
	};
});

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
	useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
}));

const { toastSuccess, toastError } = vi.hoisted(() => ({
	toastSuccess: vi.fn(),
	toastError: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError } }));

import { SensorPolicyForm } from "@/components/SensorPolicyForm";

interface SaveResult {
	success: boolean;
	error?: string;
	waterTempExpected?: boolean;
	hopperExpected?: boolean;
}

function renderForm(
	options: {
		initial?: { waterTempExpected: boolean; hopperExpected: boolean };
		canWrite?: boolean;
		result?: SaveResult;
	} = {},
) {
	const {
		initial = { waterTempExpected: true, hopperExpected: true },
		canWrite = true,
		result = { success: true, waterTempExpected: false, hopperExpected: true },
	} = options;
	const saveAction = vi.fn(async () => result);
	render(
		<SensorPolicyForm
			deviceId="dev-1"
			initial={initial}
			saveAction={saveAction}
			canWrite={canWrite}
		/>,
	);
	return { saveAction };
}

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

describe("SensorPolicyForm", () => {
	it("starts with both sensors expected", () => {
		renderForm();

		expect(
			screen.getByRole("switch", { name: "Water temperature sensor installed" }),
		).toBeChecked();
		expect(screen.getByRole("switch", { name: "Hopper level sensor installed" })).toBeChecked();
		expect(screen.queryByText("Intentionally unplugged — not a fault.")).not.toBeInTheDocument();
	});

	it("explains an unplugged sensor and saves the pair", async () => {
		const { saveAction } = renderForm();

		fireEvent.click(
			screen.getByRole("switch", { name: "Water temperature sensor installed" }),
		);
		expect(screen.getByText("Intentionally unplugged — not a fault.")).toBeInTheDocument();
		expect(screen.getByText("Not saved yet.")).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "Save sensor settings" }));

		await waitFor(() =>
			expect(saveAction).toHaveBeenCalledWith("dev-1", {
				waterTempExpected: false,
				hopperExpected: true,
			}),
		);
		expect(toastSuccess).toHaveBeenCalledWith(
			"Sensor settings saved. The device applies them on its next poll.",
		);
		expect(refresh).toHaveBeenCalled();
		expect(screen.queryByText("Not saved yet.")).not.toBeInTheDocument();
	});

	it("shows the pair the server stored, not only what was clicked", async () => {
		const { saveAction } = renderForm({
			result: { success: true, waterTempExpected: true, hopperExpected: false },
		});

		fireEvent.click(
			screen.getByRole("switch", { name: "Water temperature sensor installed" }),
		);
		fireEvent.click(screen.getByRole("button", { name: "Save sensor settings" }));

		await waitFor(() => expect(saveAction).toHaveBeenCalled());
		expect(
			screen.getByRole("switch", { name: "Water temperature sensor installed" }),
		).toBeChecked();
		expect(screen.getByRole("switch", { name: "Hopper level sensor installed" })).not.toBeChecked();
	});

	it("keeps the edit and reports an error when the save fails", async () => {
		const { saveAction } = renderForm({
			result: { success: false, error: "Could not save the sensor settings." },
		});

		fireEvent.click(screen.getByRole("switch", { name: "Hopper level sensor installed" }));
		fireEvent.click(screen.getByRole("button", { name: "Save sensor settings" }));

		await waitFor(() => expect(saveAction).toHaveBeenCalled());
		expect(toastError).toHaveBeenCalledWith("Could not save the sensor settings.");
		expect(screen.getByRole("alert")).toHaveTextContent("Could not save the sensor settings.");
		expect(
			screen.getByRole("switch", { name: "Hopper level sensor installed" }),
		).not.toBeChecked();
		expect(refresh).not.toHaveBeenCalled();
	});

	it("disables both switches and the save button without write permission", () => {
		renderForm({ canWrite: false });

		expect(
			screen.getByRole("switch", { name: "Water temperature sensor installed" }),
		).toBeDisabled();
		expect(screen.getByRole("switch", { name: "Hopper level sensor installed" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Save sensor settings" })).toBeDisabled();
	});
});
