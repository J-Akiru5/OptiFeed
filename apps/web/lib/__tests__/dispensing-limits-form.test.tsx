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

function field(label: string) {
	return screen.getByLabelText(label);
}

afterEach(cleanup);

describe("DispensingLimitsForm", () => {
	it("shows blanks with one simple unlimited hint and submits 0 for every blank field", async () => {
		const { saveAction } = renderForm();

		expect(field("Maximum dispenses per hour")).toHaveValue(null);
		expect(field("Minimum gap between dispenses")).toHaveValue(null);
		expect(field("Maximum relay run time")).toHaveValue(null);
		expect(field("Minimum motor pulse")).toHaveValue(null);
		expect(screen.getAllByText("Leave blank for unlimited.")).toHaveLength(4);
		expect(screen.queryByText(/Currently using/)).not.toBeInTheDocument();
		expect(screen.queryByText(/1-60|1 to 3600|5 to 3600|50 to 2000/)).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /increase/i })).not.toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "Save dispensing limits" }));

		await waitFor(() =>
			expect(saveAction).toHaveBeenCalledWith("dev-1", {
				maxDispensesPerHour: 0,
				minDispenseGapS: 0,
				maxDispenseMs: 0,
				motorMinPulseMs: 0,
			}),
		);
		expect(screen.getByText("Dispensing limits saved.")).toBeInTheDocument();
	});

	it("accepts 0 or blank as unlimited, while rejecting fractional and out-of-envelope values", () => {
		const { saveAction } = renderForm();
		const save = screen.getByRole("button", { name: "Save dispensing limits" });

		const perHour = field("Maximum dispenses per hour");
		fireEvent.change(perHour, { target: { value: "61" } });
		expect(screen.getByRole("alert")).toHaveTextContent("Enter a valid number or leave blank.");
		expect(perHour).toHaveAttribute("aria-invalid", "true");
		expect(save).toBeDisabled();

		fireEvent.change(perHour, { target: { value: "12.5" } });
		expect(screen.getByRole("alert")).toHaveTextContent("Enter a valid number or leave blank.");

		fireEvent.change(perHour, { target: { value: "" } });
		const gap = field("Minimum gap between dispenses");
		fireEvent.change(gap, { target: { value: "0" } });
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		fireEvent.change(gap, { target: { value: "3601" } });
		expect(screen.getByRole("alert")).toBeInTheDocument();

		fireEvent.change(gap, { target: { value: "" } });
		const relay = field("Maximum relay run time");
		fireEvent.change(relay, { target: { value: "4" } });
		expect(screen.getByRole("alert")).toBeInTheDocument();
		fireEvent.change(relay, { target: { value: "0" } });
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		fireEvent.change(relay, { target: { value: "3601" } });
		expect(screen.getByRole("alert")).toBeInTheDocument();

		fireEvent.change(relay, { target: { value: "" } });
		const pulse = field("Minimum motor pulse");
		fireEvent.change(pulse, { target: { value: "49" } });
		expect(screen.getByRole("alert")).toBeInTheDocument();
		fireEvent.change(pulse, { target: { value: "0" } });
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();

		fireEvent.change(pulse, { target: { value: "49" } });
		expect(save).toBeDisabled();
		fireEvent.click(save);
		expect(saveAction).not.toHaveBeenCalled();

		fireEvent.change(pulse, { target: { value: "2000" } });
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(save).toBeEnabled();
	});

	it("sends explicit 0 for every field as unlimited", async () => {
		const { saveAction } = renderForm();

		fireEvent.change(field("Maximum dispenses per hour"), { target: { value: "0" } });
		fireEvent.change(field("Minimum gap between dispenses"), { target: { value: "0" } });
		fireEvent.change(field("Maximum relay run time"), { target: { value: "0" } });
		fireEvent.change(field("Minimum motor pulse"), { target: { value: "0" } });

		fireEvent.click(screen.getByRole("button", { name: "Save dispensing limits" }));

		await waitFor(() =>
			expect(saveAction).toHaveBeenCalledWith("dev-1", {
				maxDispensesPerHour: 0,
				minDispenseGapS: 0,
				maxDispenseMs: 0,
				motorMinPulseMs: 0,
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

		expect(field("Maximum dispenses per hour")).toHaveValue(12);
		expect(field("Minimum gap between dispenses")).toHaveValue(15);
		const relay = field("Maximum relay run time");
		expect(relay).toHaveValue(120);
		expect(field("Minimum motor pulse")).toHaveValue(300);

		fireEvent.change(relay, { target: { value: "45" } });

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

	it("clears every field to unlimited by submitting zeros", async () => {
		const { saveAction } = renderForm({
			initial: {
				maxDispensesPerHour: 12,
				minDispenseGapS: 15,
				maxDispenseMs: 120_000,
				motorMinPulseMs: 300,
			},
		});

		fireEvent.click(screen.getByRole("button", { name: "Clear limits" }));

		await waitFor(() =>
			expect(saveAction).toHaveBeenCalledWith("dev-1", {
				maxDispensesPerHour: 0,
				minDispenseGapS: 0,
				maxDispenseMs: 0,
				motorMinPulseMs: 0,
			}),
		);
		await waitFor(() => expect(field("Maximum dispenses per hour")).toHaveValue(null));
		expect(field("Minimum gap between dispenses")).toHaveValue(null);
		expect(field("Maximum relay run time")).toHaveValue(null);
		expect(field("Minimum motor pulse")).toHaveValue(null);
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

		expect(field("Maximum dispenses per hour")).toBeDisabled();
		expect(field("Minimum gap between dispenses")).toBeDisabled();
		expect(field("Maximum relay run time")).toBeDisabled();
		expect(field("Minimum motor pulse")).toBeDisabled();
		expect(screen.getByRole("button", { name: "Save dispensing limits" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Clear limits" })).toBeDisabled();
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
		expect(screen.getByRole("button", { name: "Clear limits" })).toBeDisabled();
		expect(field("Maximum dispenses per hour")).toBeDisabled();

		resolveSave({ success: true });
		expect(await screen.findByText("Dispensing limits saved.")).toBeInTheDocument();
	});
});
