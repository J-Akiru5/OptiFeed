import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return { useTranslations: (namespace: string) => createTranslator(namespace) };
});

const actionMocks = vi.hoisted(() => ({ logManualFeed: vi.fn() }));

vi.mock("@/lib/actions/feed-log", () => ({
	logManualFeed: actionMocks.logManualFeed,
}));

import { LogFeedDialog } from "@/components/LogFeedDialog";

beforeEach(() => {
	vi.clearAllMocks();
});

describe("LogFeedDialog", () => {
	it("opens with the hand-fed source and validates the amount", async () => {
		render(<LogFeedDialog deviceId="dev-1" canWrite defaultGrams={999.6} />);

		fireEvent.click(screen.getByRole("button", { name: /Log Feed/ }));

		expect(screen.getByRole("dialog", { name: "Log feed" })).toBeTruthy();
		expect(screen.getByText("Hand-fed day")).toBeTruthy();
		expect(screen.getByText("Dashboard dispense")).toBeTruthy();
		expect(screen.getByText("Button dispense")).toBeTruthy();

		fireEvent.change(screen.getByLabelText("Grams"), { target: { value: "100" } });
		fireEvent.change(screen.getByLabelText("When"), { target: { value: "2099-01-01T00:00" } });
		fireEvent.click(screen.getByRole("button", { name: "Save feed" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("Time cannot be in the future.");
		expect(actionMocks.logManualFeed).not.toHaveBeenCalled();
	});

	it("disables the trigger when the user cannot write", () => {
		render(<LogFeedDialog deviceId="dev-1" canWrite={false} defaultGrams={999.6} />);

		expect(screen.getByRole("button", { name: /Log Feed/ })).toBeDisabled();
	});
});
