import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return {
		useTranslations: (namespace: string) => createTranslator(namespace),
	};
});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import {
	DispensingLimitsForm,
	type DispensingLimitsInitial,
} from "@/components/settings/DispensingLimitsForm";

const EMPTY_LIMITS: DispensingLimitsInitial = {
	maxDispensesPerHour: null,
	minDispenseGapS: null,
	maxDispenseMs: null,
	motorMinPulseMs: null,
};

function renderForm(
	options: {
		initial?: Partial<DispensingLimitsInitial>;
		canWrite?: boolean;
		result?: { success: boolean; error?: string };
	} = {},
) {
	const { initial = {}, canWrite = true, result = { success: true } } = options;
	const saveAction = vi.fn(async (_deviceId: string, _input: DispensingLimitsInitial) => result);
	render(
		<DispensingLimitsForm
			deviceId="dev-1"
			initial={{ ...EMPTY_LIMITS, ...initial }}
			saveAction={saveAction}
			canWrite={canWrite}
		/>,
	);
	return { saveAction };
}

afterEach(cleanup);

describe("DispensingLimitsForm", () => {
	it("shows default help and submits nulls for every blank field", async () => {
		const { saveAction } = renderForm();

		expect(screen.getByLabelText("Maximum dispenses per hour (1-60, 0 = unlimited)")).toHaveValue(
			null,
		);
		expect(screen.getByLabelText("Minimum gap between dispenses (s)")).toHaveValue(null);
		expect(screen.getByLabelText("Maximum relay run time (s)")).toHaveValue(null);
		expect(screen.getByLabelText("Minimum motor pulse (ms)")).toHaveValue(null);
		expect(screen.getByText(/Currently using default: 6 per hour\./)).toBeInTheDocument();
		expect(screen.getByText(/Currently using default: 10 s\./)).toBeInTheDocument();
		expect(screen.getByText(/Currently using default: 300 s\./)).toBeInTheDocument();
		expect(screen.getByText(/Currently using default: 250 ms\./)).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "Save dispensing limits" }));

		await waitFor(() =>
			expect(saveAction).toHaveBeenCalledWith("dev-1", {
				maxDispensesPerHour: null,
				minDispenseGapS: null,
				maxDispenseMs: null,
				motorMinPulseMs: null,
			}),
		);
		expect(screen.getByText("Dispensing limits saved.")).toBeInTheDocument();
	});

	it("validates each field envelope inline and disables save while invalid", () => {
		const { saveAction } = renderForm();
		const save = screen.getByRole("button", { name: "Save dispensing limits" });

		const perHour = screen.getByLabelText("Maximum dispenses per hour (1-60, 0 = unlimited)");
		fireEvent.change(perHour, { target: { value: "61" } });
		expect(screen.getByRole("alert")).toHaveTextContent("Enter a value from 0 to 60.");
		expect(perHour).toHaveAttribute("aria-invalid", "true");
		expect(save).toBeDisabled();

		fireEvent.change(perHour, { target: { value: "12.5" } });
		expect(screen.getByRole("alert")).toHaveTextContent("Use whole numbers only.");

		fireEvent.change(perHour, { target: { value: "" } });
		const gap = screen.getByLabelText("Minimum gap between dispenses (s)");
		fireEvent.change(gap, { target: { value: "0" } });
		expect(screen.getByRole("alert")).toHaveTextContent("Enter a value from 1 to 3600.");
		fireEvent.change(gap, { target: { value: "3601" } });
		expect(screen.getByRole("alert")).toHaveTextContent("Enter a value from 1 to 3600.");

		fireEvent.change(gap, { target: { value: "" } });
		const relay = screen.getByLabelText("Maximum relay run time (s)");
		fireEvent.change(relay, { target: { value: "4" } });
		expect(screen.getByRole("alert")).toHaveTextContent("Enter a value from 5 to 3600.");
		fireEvent.change(relay, { target: { value: "3601" } });
		expect(screen.getByRole("alert")).toHaveTextContent("Enter a value from 5 to 3600.");

		fireEvent.change(relay, { target: { value: "" } });
		const pulse = screen.getByLabelText("Minimum motor pulse (ms)");
		fireEvent.change(pulse, { target: { value: "49" } });
		expect(screen.getByRole("alert")).toHaveTextContent("Enter a value from 50 to 2000.");
		fireEvent.change(pulse, { target: { value: "2001" } });
		expect(screen.getByRole("alert")).toHaveTextContent("Enter a value from 50 to 2000.");

		fireEvent.click(save);
		expect(saveAction).not.toHaveBeenCalled();

		fireEvent.change(pulse, { target: { value: "2000" } });
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(save).toBeEnabled();
	});

	it("accepts 0 per hour as unlimited and sends 0 rather than null", async () => {
		const { saveAction } = renderForm();

		const perHour = screen.getByLabelText("Maximum dispenses per hour (1-60, 0 = unlimited)");
		fireEvent.change(perHour, { target: { value: "0" } });
		expect(screen.getByText(/Current setting: Unlimited\./)).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "Save dispensing limits" }));

		await waitFor(() =>
			expect(saveAction).toHaveBeenCalledWith("dev-1", {
				maxDispensesPerHour: 0,
				minDispenseGapS: null,
				maxDispenseMs: null,
				motorMinPulseMs: null,
			}),
		);
	});

	it("shows stored relay time in seconds and converts edited seconds to milliseconds", async () => {
		const { saveAction } = renderForm({
			initial: {
				maxDispensesPerHour: 12,
				minDispenseGapS: 15,
				maxDispenseMs: 120_000,
				motorMinPulseMs: 300,
			},
		});

		expect(screen.getByLabelText("Maximum dispenses per hour (1-60, 0 = unlimited)")).toHaveValue(
			12,
		);
		expect(screen.getByLabelText("Minimum gap between dispenses (s)")).toHaveValue(15);
		const relay = screen.getByLabelText("Maximum relay run time (s)");
		expect(relay).toHaveValue(120);
		expect(screen.getByLabelText("Minimum motor pulse (ms)")).toHaveValue(300);

		fireEvent.change(relay, { target: { value: "45" } });
		expect(screen.getByText(/Current setting: 45 s\./)).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "Save dispensing limits" }));

		await waitFor(() =>
			expect(saveAction).toHaveBeenCalledWith("dev-1", {
				maxDispensesPerHour: 12,
				minDispenseGapS: 15,
				maxDispenseMs: 45_000,
				motorMinPulseMs: 300,
			}),
		);
	});

	it("resets every field to the platform/firmware default by submitting nulls", async () => {
		const { saveAction } = renderForm({
			initial: {
				maxDispensesPerHour: 12,
				minDispenseGapS: 15,
				maxDispenseMs: 120_000,
				motorMinPulseMs: 300,
			},
		});

		fireEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));

		await waitFor(() =>
			expect(saveAction).toHaveBeenCalledWith("dev-1", {
				maxDispensesPerHour: null,
				minDispenseGapS: null,
				maxDispenseMs: null,
				motorMinPulseMs: null,
			}),
		);
		await waitFor(() =>
			expect(screen.getByLabelText("Maximum dispenses per hour (1-60, 0 = unlimited)")).toHaveValue(
				null,
			),
		);
		expect(screen.getByLabelText("Minimum gap between dispenses (s)")).toHaveValue(null);
		expect(screen.getByLabelText("Maximum relay run time (s)")).toHaveValue(null);
		expect(screen.getByLabelText("Minimum motor pulse (ms)")).toHaveValue(null);
		expect(screen.getByText("Dispensing limits saved.")).toBeInTheDocument();
	});

	it("shows a failed save with role=alert and does not mark it saved", async () => {
		const { saveAction } = renderForm({ result: { success: false } });

		fireEvent.click(screen.getByRole("button", { name: "Save dispensing limits" }));

		await waitFor(() => expect(saveAction).toHaveBeenCalled());
		expect(await screen.findByRole("alert")).toHaveTextContent(
			"Could not save the dispensing limits.",
		);
		expect(screen.queryByText("Dispensing limits saved.")).not.toBeInTheDocument();
	});

	it("disables every field and control without write permission", () => {
		renderForm({ canWrite: false });

		expect(
			screen.getByLabelText("Maximum dispenses per hour (1-60, 0 = unlimited)"),
		).toBeDisabled();
		expect(screen.getByLabelText("Minimum gap between dispenses (s)")).toBeDisabled();
		expect(screen.getByLabelText("Maximum relay run time (s)")).toBeDisabled();
		expect(screen.getByLabelText("Minimum motor pulse (ms)")).toBeDisabled();
		expect(screen.getByRole("button", { name: "Save dispensing limits" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Reset to defaults" })).toBeDisabled();
	});

	it("disables fields and controls while a save is pending", async () => {
		let resolveSave!: (value: { success: boolean }) => void;
		const saveAction = vi.fn(
			() =>
				new Promise<{ success: boolean }>((resolve) => {
					resolveSave = resolve;
				}),
		);
		render(
			<DispensingLimitsForm
				deviceId="dev-1"
				initial={EMPTY_LIMITS}
				saveAction={saveAction}
				canWrite
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Save dispensing limits" }));

		expect(await screen.findByRole("button", { name: "Saving…" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Reset to defaults" })).toBeDisabled();
		expect(
			screen.getByLabelText("Maximum dispenses per hour (1-60, 0 = unlimited)"),
		).toBeDisabled();

		resolveSave({ success: true });
		expect(await screen.findByText("Dispensing limits saved.")).toBeInTheDocument();
	});
});
