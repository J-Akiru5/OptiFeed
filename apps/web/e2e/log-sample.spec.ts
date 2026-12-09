import { expect, test } from "@playwright/test";

import { login } from "./helpers";

test("saving a sample shows the feed calculation result and a sampling batch card", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await login(page);
	await page.goto("/en/dashboard/log-sample");

	// Average Mode is the default.
	const saveButton = page.getByRole("button", { name: "Save Sample" });

	await page.locator("#weightGrams").fill("220");
	await page.locator("#lengthCm").fill("24");
	await page.locator("#sampleCount").fill("20");
	await page.locator("#batchLabel").fill("e2e-batch-2026");

	// A sample only counts once a staff member confirms it (#3 objective): with
	// the measurements filled in, the save is still blocked until the
	// confirmation box is ticked.
	await expect(page.locator("#biomass-confirm")).not.toBeChecked();
	await expect(saveButton).toBeDisabled();

	await page.locator("#biomass-confirm").check();
	await expect(saveButton).toBeEnabled();

	await saveButton.click();

	// Result panel with the calculated feed amount. The headline is status
	// specific (#751): green/applied, kept by a safety guard, unchanged, or
	// skipped. Any of them is a valid outcome for this fixture.
	await expect(
		page.getByText(
			/Feed to dispense per feeding|Calculated dose|Current schedule|No schedule update/,
		),
	).toBeVisible({ timeout: 20_000 });
	// The applied sentence renders the dose as `798.80g` (no space before the
	// unit); accept either spacing so the assertion tracks the copy, not a
	// formatting accident.
	await expect(page.getByText(/\d+\.\d{2}\s?g/)).toBeVisible();
	await expect(page.getByText("Saved to")).toBeVisible();
	// Schedule status: applied, kept by safety guard, or skipped — any is valid here.
	await expect(
		page.getByText(/Device schedule|Schedule kept|no device is linked/i).first(),
	).toBeVisible();

	// Sampling batch card below the form.
	const section = page.locator("section[aria-labelledby='saved-batches-heading']");
	await expect(section.getByRole("heading", { name: "Saved sampling batches" })).toBeVisible();
	await expect(section.getByText("e2e-batch-2026", { exact: true })).toBeVisible();

	// "Log Another Sample" resets the form for a fresh entry.
	await page.getByRole("button", { name: "Log Another Sample" }).click();
	await expect(page.locator("#weightGrams")).toBeVisible();
	await expect(section.getByText("e2e-batch-2026", { exact: true })).toBeVisible();

	// The saved sampling batch card opens its dedicated log page.
	await section.getByRole("link", { name: /e2e-batch-2026/ }).click();
	await expect(page.getByRole("heading", { name: "e2e-batch-2026" })).toBeVisible();
	// The same sentence is also the table's screen-reader caption.
	await expect(
		page.getByRole("paragraph").filter({ hasText: "Every saved log for this sampling batch" }),
	).toBeVisible();
	await expect(page.getByRole("columnheader", { name: "Avg Weight" })).toBeVisible();
});
