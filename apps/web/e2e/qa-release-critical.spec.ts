import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";

import { E2E, login } from "./helpers";

/**
 * Release-critical QA flows.
 *
 * These are proposed additions; they are not a replacement for the existing
 * specs. They run against the isolated e2e- fixture and are deliberately
 * serial, like the rest of the authenticated suite.
 *
 * Flow 4 writes one Notification through the real ingest route, asserts the
 * exact user-visible text, then removes the rows it created. No real feeder is
 * contacted: the e2e device token is the seeded fake unit.
 */

const prisma = new PrismaClient();

test.describe("QA release-critical flows", () => {
	test.afterAll(async () => {
		await prisma.$disconnect();
	});

	test("01 — a farmer signs in and a protected URL requires a session", async ({ page }) => {
		await page.goto("/en/dashboard");
		await expect(page).toHaveURL(/\/en\/login/);

		await login(page);

		await expect(page).toHaveURL(/\/en\/dashboard/);
		await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
	});

	test("02 — a schedule change is saved and survives a reload", async ({ page }) => {
		await login(page);
		await page.goto("/en/dashboard/schedule");

		// The clean e2e fixture has no feed profile or approved calibration, and
		// the Configurable Feeding panel only offers the schedule form once an
		// active profile exists. Create both through the panel first.
		const stamp = Date.now();
		const feedName = `e2e-qa-feed-${stamp}`;
		const scheduleName = `e2e-qa-schedule-${stamp}`;
		await page.getByLabel("Profile name").fill(feedName);
		await page.getByLabel(/Feed classification/).fill("grower");
		await page.getByRole("button", { name: "Create feed profile" }).click();
		await expect(page.getByText("Feed profile saved.")).toBeVisible({ timeout: 20_000 });

		const profileCard = page.locator("li").filter({ hasText: feedName }).first();
		await expect(profileCard).toBeVisible();
		const selectForCalibration = profileCard.getByRole("button", {
			name: "Select for calibration",
		});
		if ((await selectForCalibration.count()) > 0) await selectForCalibration.click();

		await page.getByRole("button", { name: "Add calibration run" }).click();
		await expect(
			page.getByText("Calibration run recorded. Approve it before syncing schedules."),
		).toBeVisible({ timeout: 20_000 });
		await page.getByRole("button", { name: "Approve" }).click();
		await expect(page.getByText("Calibration approved.")).toBeVisible({ timeout: 20_000 });

		// Create the configurable schedule. Custom grams avoid needing a biomass
		// sample in the fresh fixture, and 0.5% keeps the persisted rate value
		// easy to distinguish from the form's 2% default.
		await page.getByLabel("Feed profile").selectOption({ label: feedName });
		await page.getByLabel("Schedule name").fill(scheduleName);
		const feedingRate = page.locator("#feedingRate:visible").first();
		await expect(feedingRate).toBeVisible();
		await feedingRate.fill("0.5");
		await page.getByLabel("Allocation mode").selectOption("custom");
		const grams = page.getByLabel("Grams");
		await expect(grams).toHaveCount(2);
		await grams.nth(0).fill("100");
		await grams.nth(1).fill("100");
		await page.getByRole("button", { name: "Create schedule" }).click();
		await expect(page.getByText("Schedule saved and queued for device sync.")).toBeVisible({
			timeout: 20_000,
		});

		// The saved schedule, its values, and the pending config version must
		// all survive a full server render.
		await page.reload();
		const savedRow = page.locator("li").filter({ hasText: scheduleName }).first();
		await expect(savedRow).toBeVisible();
		await expect(savedRow.getByText(/Total: 200 g\/day/)).toBeVisible();
		await expect(page.getByText("Pending", { exact: true }).first()).toBeVisible();
		await savedRow.getByRole("button", { name: "Edit" }).click();
		await expect(page.locator("#feedingRate:visible").first()).toHaveValue("0.5");

		// Leave no schedule behind for the next run: duplicate feeding times
		// across enabled schedules are rejected by the config compiler.
		await savedRow.getByRole("button", { name: "Delete" }).click();
		await savedRow.getByRole("button", { name: "Confirm delete" }).click();
		await expect(
			page.getByText("Schedule deleted and configuration queued for device sync."),
		).toBeVisible({ timeout: 20_000 });
	});

	test("03 — a biomass sample saves and is visible in growth", async ({ page }) => {
		await login(page);
		const batch = `qa-release-${Date.now()}`;

		await page.goto("/en/dashboard/log-sample");
		// Match the existing log-sample E2E fixture values: 250/25 can be
		// rejected by the ration safety guard, which legitimately hides the
		// "Feed to dispense per feeding" headline (#751).
		await page.locator("#weightGrams").fill("220");
		await page.locator("#lengthCm").fill("24");
		await page.locator("#sampleCount").fill("20");
		await page.locator("#batchLabel").fill(batch);

		// A sample only drives the feeder once a staff member confirms it
		// (#1003); without this the Save button stays disabled and the click
		// waits until the test times out.
		await page.locator("#biomass-confirm").check();
		await expect(page.getByRole("button", { name: "Save Sample" })).toBeEnabled();
		await page.getByRole("button", { name: "Save Sample" }).click();

		// The ration may be applied, kept by the safety guard, or skipped. All
		// are valid outcomes for this fixture; the sample must still be saved.
		// Titles come from `feedPerFeeding` / `resultUnchangedTitle` /
		// `resultSkippedTitle` in en.json.
		await expect(
			page.getByText(/Feed to dispense per feeding|Current schedule|No schedule update/),
		).toBeVisible({ timeout: 20_000 });
		await expect(page.getByText("Saved to")).toBeVisible();
		await expect(page.getByText(batch, { exact: true }).first()).toBeVisible();

		await page.goto("/en/dashboard/growth");
		await expect(page.getByText("Latest ABW").first()).toBeVisible();
		await expect(page.locator("text=220.0").filter({ visible: true }).first()).toBeVisible();
	});

	test("04 — a feed notification appears with the exact user-visible text", async ({
		page,
		request,
	}) => {
		const device = await prisma.energyDevice.findUnique({
			where: { mac: E2E.deviceMac },
			select: { id: true, token: true },
		});
		if (!device?.token) {
			throw new Error("The seeded e2e device has no token; run scripts/e2e/seed-e2e.ts.");
		}

		const eventId = `qa-notify-${Date.now()}`;
		const grams = 123.4;
		const message = `Dashboard feed completed — ${grams}g dispensed by ${E2E.deviceLabel}`;

		try {
			// Make the ingest route's one-second device rate limit deterministic,
			// and remove an earlier copy if this spec was interrupted.
			await prisma.energyDevice.update({
				where: { id: device.id },
				data: { lastSeenAt: null },
			});
			await prisma.notification.deleteMany({
				where: { pondId: E2E.pondId, message },
			});

			const response = await request.post("/api/ingest", {
				headers: { "x-device-token": device.token },
				data: {
					device_id: E2E.deviceMac,
					event_type: "feed_dispensed",
					event_id: eventId,
					timestamp: new Date().toISOString(),
					grams,
					source: "dashboard",
				},
			});
			expect(response.status(), "ingest should accept the fake device event").toBe(204);

			await login(page);
			await page.goto("/en/dashboard/notifications");

			await expect(page.getByText(message, { exact: true }).first()).toBeVisible({
				timeout: 20_000,
			});
			// Scope to the rendered list, not a specific view or `.first()`: the filter
			// chips repeat the category name (and one copy is the collapsed phone
			// panel), and the list renders a table and a card view of which only one
			// is displayed.
			const list = page.locator("[data-list-view]");
			await expect(
				list.getByText("Feeding", { exact: true }).filter({ visible: true }).first(),
			).toBeVisible();
			await expect(
				list.getByText("SUCCESS", { exact: true }).filter({ visible: true }).first(),
			).toBeVisible();
		} finally {
			await prisma.notification.deleteMany({
				where: { pondId: E2E.pondId, message },
			});
			await prisma.feedEvent.deleteMany({
				where: { deviceId: device.id, eventId },
			});
			await prisma.energyDevice.update({
				where: { id: device.id },
				data: { lastSeenAt: null },
			});
		}
	});

	test("05 — a farmer cannot open the admin or platform console", async ({ page }) => {
		await login(page);

		await page.goto("/en/admin");
		await expect(page).toHaveURL(/\/en\/dashboard/);

		await page.goto("/en/superadmin");
		await expect(page).toHaveURL(/\/en\/dashboard/);
	});

	test("06 — a platform admin can open the platform console", async ({ page }) => {
		await login(page, "platform");

		await page.goto("/en/superadmin");
		await expect(page).toHaveURL(/\/en\/superadmin/);
		await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
	});
});
