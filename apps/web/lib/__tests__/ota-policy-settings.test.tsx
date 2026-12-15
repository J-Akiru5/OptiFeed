import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const actionMocks = vi.hoisted(() => ({
	setFirmwareOtaPolicy: vi.fn(),
}));

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return {
		useTranslations: (namespace: string) => createTranslator(namespace),
	};
});

vi.mock("@/i18n/routing", () => ({
	useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock("sonner", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/actions/platform/settings", () => ({
	setFirmwareOtaPolicy: actionMocks.setFirmwareOtaPolicy,
}));

import { OtaPolicySettings } from "@/components/superadmin/ota-policy-settings";
import { FIRMWARE_OTA_FIELDS, type FirmwareValues } from "@/lib/firmware/config";
import { toast } from "sonner";

const initial = Object.fromEntries(
	FIRMWARE_OTA_FIELDS.map((field) => [field.id, field.defaultValue]),
) as FirmwareValues;

function renderForm() {
	render(<OtaPolicySettings initial={initial} />);
	return {
		start: screen.getByLabelText(/OTA window start/),
		end: screen.getByLabelText(/OTA window end/),
		reason: screen.getByPlaceholderText(/e.g./),
		save: screen.getByRole("button", { name: "Save OTA policy" }),
	};
}

describe("OtaPolicySettings", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		actionMocks.setFirmwareOtaPolicy.mockResolvedValue({
			success: true,
			value: initial,
		});
	});

	it("renders the calibrated OTA window as editable minute-of-day fields", () => {
		const { start, end } = renderForm();

		expect(start).toHaveValue(600);
		expect(start).toHaveAttribute("min", "0");
		expect(start).toHaveAttribute("max", "1440");
		expect(end).toHaveValue(900);
		expect(screen.getAllByText(/600 = 10:00 and 900 = 15:00/)).toHaveLength(2);
	});

	it("submits an edited start and end window with the rest of the policy", async () => {
		const { start, end, reason, save } = renderForm();

		fireEvent.change(start, { target: { value: "540" } });
		fireEvent.change(end, { target: { value: "600" } });
		fireEvent.change(reason, { target: { value: "Move OTA to the early morning test window" } });
		fireEvent.click(save);

		await waitFor(() =>
			expect(actionMocks.setFirmwareOtaPolicy).toHaveBeenCalledWith(
				expect.objectContaining({
					ota_window_start_min: 540,
					ota_window_end_min: 600,
				}),
				"Move OTA to the early morning test window",
			),
		);
	});

	it("rejects an inverted window before calling the server", () => {
		const { start, end, reason, save } = renderForm();

		fireEvent.change(start, { target: { value: "900" } });
		fireEvent.change(end, { target: { value: "600" } });
		fireEvent.change(reason, { target: { value: "Invalid test window" } });
		fireEvent.click(save);

		expect(toast.error).toHaveBeenCalledWith("The quiet window must start before it ends.");
		expect(actionMocks.setFirmwareOtaPolicy).not.toHaveBeenCalled();
	});
});
