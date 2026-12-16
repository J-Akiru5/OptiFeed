import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", async () => {
	const { createTranslator } = await import("./helpers/messages");
	return { useTranslations: (namespace: string) => createTranslator(namespace) };
});

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
	useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
}));

const actionMocks = vi.hoisted(() => ({
	createFeedProfile: vi.fn(),
	updateFeedProfile: vi.fn(),
	archiveFeedProfile: vi.fn(),
	createCalibrationRun: vi.fn(),
	approveCalibrationRun: vi.fn(),
	createFeedingSchedule: vi.fn(),
	updateFeedingSchedule: vi.fn(),
	setFeedingScheduleEnabled: vi.fn(),
	deleteFeedingSchedule: vi.fn(),
	forceResyncDeviceConfig: vi.fn(),
}));

vi.mock("@/lib/actions/feed-profiles", () => ({
	createFeedProfile: actionMocks.createFeedProfile,
	updateFeedProfile: actionMocks.updateFeedProfile,
	archiveFeedProfile: actionMocks.archiveFeedProfile,
	createCalibrationRun: actionMocks.createCalibrationRun,
	approveCalibrationRun: actionMocks.approveCalibrationRun,
}));
vi.mock("@/lib/actions/feeding-schedules", () => ({
	createFeedingSchedule: actionMocks.createFeedingSchedule,
	updateFeedingSchedule: actionMocks.updateFeedingSchedule,
	setFeedingScheduleEnabled: actionMocks.setFeedingScheduleEnabled,
	deleteFeedingSchedule: actionMocks.deleteFeedingSchedule,
	forceResyncDeviceConfig: actionMocks.forceResyncDeviceConfig,
}));

import {
	ConfigurableFeedingPanel,
	type ConfigurableCalibration,
	type ConfigurableProfile,
	type ConfigurableSchedule,
	type ConfigurableVersion,
} from "@/components/feeding/configurable-feeding-panel";

const PROFILE: ConfigurableProfile = {
	id: "profile-1",
	name: "Grower pellets",
	classification: "grower",
	minAvgWeightG: 100,
	maxAvgWeightG: 500,
	pelletSizeMm: 2.5,
	description: "Current crop feed",
	archivedAt: null,
};

const CALIBRATION: ConfigurableCalibration = {
	id: "cal-1",
	feedProfileId: "profile-1",
	durationMs: 10_000,
	measuredGrams: 40,
	gramsPerSecond: 4,
	accepted: true,
	createdAt: "2026-12-15T08:00:00.000Z",
};

const SCHEDULE: ConfigurableSchedule = {
	id: "sched-1",
	name: "Twice daily",
	enabled: true,
	allocationMode: "equal",
	feedingRatePct: 2,
	daysOfWeek: 127,
	feedProfileId: "profile-1",
	calibrationRunId: null,
	feedProfile: { id: "profile-1", name: "Grower pellets", archivedAt: null },
	allocations: [
		{ timeLocal: "06:00", grams: 0 },
		{ timeLocal: "18:00", grams: 0 },
	],
};

const VERSION: ConfigurableVersion = {
	id: "cv-1",
	version: 3,
	status: "acked",
	createdAt: "2026-12-15T08:00:00.000Z",
	acknowledgedAt: "2026-12-15T08:01:00.000Z",
	error: null,
	payloadVersion: 2,
	paused: false,
};

function renderPanel(
	overrides: Partial<React.ComponentProps<typeof ConfigurableFeedingPanel>> = {},
) {
	return render(
		<ConfigurableFeedingPanel
			deviceId="device-1"
			canWrite
			initialProfiles={[PROFILE]}
			initialCalibrations={[CALIBRATION]}
			initialSchedules={[SCHEDULE]}
			initialVersions={[VERSION]}
			{...overrides}
		/>,
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	actionMocks.createFeedProfile.mockResolvedValue({
		success: true,
		profile: { ...PROFILE, id: "profile-2", name: "Starter", classification: "starter" },
	});
	actionMocks.updateFeedProfile.mockResolvedValue({
		success: true,
		profile: { ...PROFILE, name: "Renamed grower" },
	});
	actionMocks.archiveFeedProfile.mockResolvedValue({
		success: true,
		profile: { ...PROFILE, archivedAt: "2026-12-15T09:00:00.000Z" },
	});
	actionMocks.createCalibrationRun.mockResolvedValue({
		success: true,
		calibration: {
			...CALIBRATION,
			id: "cal-2",
			gramsPerSecond: 2.5,
			accepted: false,
		},
	});
	actionMocks.approveCalibrationRun.mockResolvedValue({
		success: true,
		calibration: CALIBRATION,
	});
	actionMocks.createFeedingSchedule.mockResolvedValue({
		success: true,
		version: 2,
		requiresV2: true,
	});
	actionMocks.updateFeedingSchedule.mockResolvedValue({
		success: true,
		version: 2,
		requiresV2: true,
	});
	actionMocks.setFeedingScheduleEnabled.mockResolvedValue({
		success: true,
		version: 2,
		requiresV2: true,
	});
	actionMocks.deleteFeedingSchedule.mockResolvedValue({ success: true, version: 1 });
	actionMocks.forceResyncDeviceConfig.mockResolvedValue({
		success: true,
		version: 3,
		requiresV2: false,
	});
});

afterEach(() => {
	cleanup();
});

describe("ConfigurableFeedingPanel", () => {
	it("renders feed profiles, approved calibration, schedules and sync state", () => {
		renderPanel();
		expect(screen.getByText("Configurable feeding")).toBeInTheDocument();
		expect(screen.getAllByText("Grower pellets").length).toBeGreaterThan(0);
		expect(screen.getByText("Latest approved rate: 4 g/s")).toBeInTheDocument();
		expect(screen.getByText("Twice daily")).toBeInTheDocument();
		expect(screen.getAllByText(/Every day/).length).toBeGreaterThan(0);
		expect(screen.getByText("Acknowledged", { selector: "span" })).toBeInTheDocument();
		expect(screen.getByText("Schema v2", { exact: false })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Force Resync" })).toBeEnabled();
		expect(document.querySelector('[data-help="schedule-editor"]')).not.toBeNull();
		expect(document.querySelector('[data-help="schedule-save"]')).not.toBeNull();
		expect(screen.getByLabelText("Daily feeding rate (% of biomass)")).toHaveAttribute(
			"id",
			"feedingRate",
		);
	});

	it("creates, edits and archives a feed profile", async () => {
		renderPanel();
		fireEvent.change(screen.getByLabelText("Profile name"), { target: { value: "Starter" } });
		fireEvent.change(screen.getByLabelText(/Feed classification/), {
			target: { value: "starter" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Create feed profile" }));
		await waitFor(() =>
			expect(actionMocks.createFeedProfile).toHaveBeenCalledWith(
				expect.objectContaining({
					deviceId: "device-1",
					name: "Starter",
					classification: "starter",
				}),
			),
		);
		expect(await screen.findByText("Feed profile saved.")).toBeInTheDocument();
		expect(screen.getAllByText("Starter").length).toBeGreaterThan(0);

		await waitFor(() => expect(screen.getAllByRole("button", { name: "Edit" })[0]).toBeEnabled());
		fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
		fireEvent.change(screen.getByLabelText("Profile name"), {
			target: { value: "Renamed grower" },
		});
		const saveProfile = await screen.findByRole("button", { name: "Save changes" });
		await waitFor(() => expect(saveProfile).toBeEnabled());
		fireEvent.click(saveProfile);
		await waitFor(() =>
			expect(actionMocks.updateFeedProfile).toHaveBeenCalledWith(
				"profile-1",
				expect.objectContaining({ name: "Renamed grower" }),
			),
		);
		expect(screen.getAllByText("Renamed grower").length).toBeGreaterThan(0);

		const archiveButton = screen.getAllByRole("button", { name: "Archive" })[0];
		await waitFor(() => expect(archiveButton).toBeEnabled());
		fireEvent.click(archiveButton);
		await waitFor(() =>
			expect(actionMocks.archiveFeedProfile).toHaveBeenCalledWith("profile-1", "device-1"),
		);
		expect(
			await screen.findByText("Feed profile archived. Historical feeds keep their link."),
		).toBeInTheDocument();
	});

	it("records and approves a calibration run", async () => {
		renderPanel();
		fireEvent.change(screen.getByLabelText("Measured run duration (ms)"), {
			target: { value: "12000" },
		});
		fireEvent.change(screen.getByLabelText("Measured feed (g)"), {
			target: { value: "30" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Add calibration run" }));
		await waitFor(() =>
			expect(actionMocks.createCalibrationRun).toHaveBeenCalledWith({
				deviceId: "device-1",
				feedProfileId: "profile-1",
				durationMs: 12000,
				measuredGrams: 30,
			}),
		);
		expect(
			await screen.findByText("Calibration run recorded. Approve it before syncing schedules."),
		).toBeInTheDocument();

		const approveButton = await screen.findByRole("button", { name: "Approve" });
		await waitFor(() => expect(approveButton).toBeEnabled());
		fireEvent.click(approveButton);
		await waitFor(() => expect(actionMocks.approveCalibrationRun).toHaveBeenCalledWith("cal-2"));
		expect(await screen.findByText("Calibration approved.")).toBeInTheDocument();
	});

	it("creates a custom schedule and warns when firmware v2 is required", async () => {
		renderPanel({ initialSchedules: [], initialVersions: [] });
		fireEvent.change(screen.getByLabelText("Schedule name"), { target: { value: "Split feeds" } });
		fireEvent.change(screen.getByLabelText("Allocation mode"), { target: { value: "custom" } });
		fireEvent.click(screen.getByLabelText("Mon"));
		const gramInputs = screen.getAllByLabelText("Grams");
		fireEvent.change(gramInputs[0], { target: { value: "120" } });
		fireEvent.change(gramInputs[1], { target: { value: "80" } });
		fireEvent.click(screen.getByRole("button", { name: "Add feeding time" }));
		expect(screen.getAllByLabelText("Grams")).toHaveLength(3);
		fireEvent.click(screen.getByRole("button", { name: "Remove feeding time 3" }));
		expect(screen.getAllByLabelText("Grams")).toHaveLength(2);

		fireEvent.click(screen.getByRole("button", { name: "Create schedule" }));
		await waitFor(() =>
			expect(actionMocks.createFeedingSchedule).toHaveBeenCalledWith(
				expect.objectContaining({
					deviceId: "device-1",
					name: "Split feeds",
					allocationMode: "custom",
					daysOfWeek: 127 ^ 1,
					feedProfileId: "profile-1",
					allocations: [
						{ timeLocal: "06:00", grams: 120 },
						{ timeLocal: "18:00", grams: 80 },
					],
				}),
			),
		);
		expect(await screen.findByText(/firmware schema v2/)).toBeInTheDocument();
		expect(refresh).toHaveBeenCalled();
	});

	it("edits, disables, deletes and refreshes schedules", async () => {
		renderPanel();
		const editButtons = screen.getAllByRole("button", { name: "Edit" });
		fireEvent.click(editButtons[editButtons.length - 1]);
		fireEvent.change(screen.getByLabelText("Schedule name"), {
			target: { value: "Renamed schedule" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Save schedule" }));
		await waitFor(() =>
			expect(actionMocks.updateFeedingSchedule).toHaveBeenCalledWith(
				"sched-1",
				expect.objectContaining({ name: "Renamed schedule" }),
			),
		);
		expect(
			await screen.findByText("Schedule saved and queued for device sync."),
		).toBeInTheDocument();

		const disableButton = screen.getByRole("button", { name: "Disable" });
		await waitFor(() => expect(disableButton).toBeEnabled());
		fireEvent.click(disableButton);
		await waitFor(() =>
			expect(actionMocks.setFeedingScheduleEnabled).toHaveBeenCalledWith("sched-1", false),
		);
		expect(
			await screen.findByText("Schedule updated and queued for device sync."),
		).toBeInTheDocument();

		const deleteButton = screen.getByRole("button", { name: "Delete" });
		await waitFor(() => expect(deleteButton).toBeEnabled());
		fireEvent.click(deleteButton);
		fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
		await waitFor(() => expect(actionMocks.deleteFeedingSchedule).toHaveBeenCalledWith("sched-1"));
		expect(
			await screen.findByText("Schedule deleted and configuration queued for device sync."),
		).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
		expect(refresh).toHaveBeenCalled();
	});

	it("forces a configuration resync for the device and refreshes", async () => {
		actionMocks.forceResyncDeviceConfig.mockResolvedValue({
			success: true,
			version: 4,
			requiresV2: true,
		});
		renderPanel();
		const button = screen.getByRole("button", { name: "Force Resync" });
		expect(button).toBeEnabled();
		fireEvent.click(button);
		await waitFor(() =>
			expect(actionMocks.forceResyncDeviceConfig).toHaveBeenCalledWith("device-1"),
		);
		expect(await screen.findByText("Changes saved!")).toBeInTheDocument();
		expect(await screen.findByText(/firmware schema v2/)).toBeInTheDocument();
		expect(refresh).toHaveBeenCalled();
	});

	it("shows Force Resync server errors without refreshing", async () => {
		actionMocks.forceResyncDeviceConfig.mockResolvedValue({
			success: false,
			error: "No approved calibration exists for Grower on this feeder.",
		});
		renderPanel();
		fireEvent.click(screen.getByRole("button", { name: "Force Resync" }));
		expect(
			await screen.findByText("No approved calibration exists for Grower on this feeder."),
		).toBeInTheDocument();
		expect(refresh).not.toHaveBeenCalled();
	});

	it("shows thrown Force Resync errors", async () => {
		actionMocks.forceResyncDeviceConfig.mockRejectedValue(new Error("Forbidden"));
		renderPanel();
		fireEvent.click(screen.getByRole("button", { name: "Force Resync" }));
		expect(await screen.findByText("Forbidden")).toBeInTheDocument();
		expect(refresh).not.toHaveBeenCalled();
	});

	it("shows readable server errors for profile, calibration and schedule failures", async () => {
		actionMocks.createFeedProfile.mockResolvedValue({ success: false, error: "Duplicate name." });
		actionMocks.createCalibrationRun.mockResolvedValue({
			success: false,
			error: "No active profile.",
		});
		actionMocks.updateFeedingSchedule.mockResolvedValue({
			success: false,
			error: "Over daily ceiling.",
		});
		renderPanel();
		fireEvent.change(screen.getByLabelText("Profile name"), { target: { value: "Grower" } });
		fireEvent.change(screen.getByLabelText(/Feed classification/), { target: { value: "x" } });
		fireEvent.click(screen.getByRole("button", { name: "Create feed profile" }));
		expect(await screen.findByText("Duplicate name.")).toBeInTheDocument();

		const calibrationButton = screen.getByRole("button", { name: "Add calibration run" });
		await waitFor(() => expect(calibrationButton).toBeEnabled());
		fireEvent.click(calibrationButton);
		expect(await screen.findByText("No active profile.")).toBeInTheDocument();

		const editButtons = screen.getAllByRole("button", { name: "Edit" });
		await waitFor(() => expect(editButtons[editButtons.length - 1]).toBeEnabled());
		fireEvent.click(editButtons[editButtons.length - 1]);
		const saveSchedule = screen.getByRole("button", { name: "Save schedule" });
		fireEvent.click(saveSchedule);
		expect(await screen.findByText("Over daily ceiling.")).toBeInTheDocument();
	});

	it("hides write controls in read-only mode and handles empty states", () => {
		renderPanel({
			canWrite: false,
			initialProfiles: [],
			initialCalibrations: [],
			initialSchedules: [],
			initialVersions: [],
		});
		expect(screen.getAllByText("No feed profiles yet", { exact: false }).length).toBeGreaterThan(0);
		expect(screen.queryByRole("button", { name: "Create feed profile" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Create schedule" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Force Resync" })).toBeDisabled();
		expect(screen.getByText("No configuration version has been queued yet.")).toBeInTheDocument();
	});

	it("shows archived profile and schedule status variants", () => {
		renderPanel({
			initialProfiles: [
				{ ...PROFILE, id: "profile-old", name: "Old feed", archivedAt: "2026-12-01T00:00:00.000Z" },
			],
			initialCalibrations: [
				{ ...CALIBRATION, id: "cal-pending", accepted: false, gramsPerSecond: null },
			],
			initialSchedules: [
				{ ...SCHEDULE, enabled: false },
				{
					...SCHEDULE,
					id: "sched-custom",
					name: "Custom",
					allocationMode: "custom",
					daysOfWeek: 31,
					allocations: [
						{ timeLocal: "12:00", grams: 100 },
						{ timeLocal: "20:00", grams: 50 },
					],
				},
			],
			initialVersions: [
				{
					...VERSION,
					id: "cv-pending",
					version: 4,
					status: "pending",
					acknowledgedAt: null,
					paused: true,
				},
				{
					...VERSION,
					id: "cv-sent",
					version: 5,
					status: "sent",
					acknowledgedAt: null,
				},
				{
					...VERSION,
					id: "cv-failed",
					version: 6,
					status: "failed",
					acknowledgedAt: null,
					error: "Device rejected",
				},
			],
		});
		expect(screen.getAllByText("Archived").length).toBeGreaterThan(0);
		expect(screen.getByText("No approved calibration yet", { exact: false })).toBeInTheDocument();
		expect(screen.getByText("Custom")).toBeInTheDocument();
		expect(screen.getByText("Disabled")).toBeInTheDocument();
		expect(screen.getAllByText("Paused", { selector: "span" }).length).toBeGreaterThan(0);
		expect(screen.getByText("Pending", { selector: "span" })).toBeInTheDocument();
		expect(screen.getByText("Sent to device")).toBeInTheDocument();
		expect(screen.getByText("Failed")).toBeInTheDocument();
		expect(screen.getByText("Device reported: Device rejected")).toBeInTheDocument();
		expect(screen.getByText(/Mon, Tue, Wed, Thu, Fri/)).toBeInTheDocument();
		const profileCard = screen.getByText("Old feed").closest("li");
		expect(profileCard).not.toBeNull();
		expect(within(profileCard as HTMLElement).queryByRole("button", { name: "Edit" })).toBeNull();
	});
});
