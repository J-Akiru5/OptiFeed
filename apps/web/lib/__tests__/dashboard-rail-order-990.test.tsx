import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { CONTROL_ROOM_ORDER } from "@/components/dashboard/control-room/control-room-shell";

/**
 * #990: the farmer dashboard put the alerts second and Feed Now after the pond.
 * The greeting and the quick feed are the two things a farmer acts on first, so
 * the rail runs header -> Feed Now -> live readings -> pond/history -> controls,
 * with the alerts last.
 *
 * Above `xl` every rail child carries `xl:order-none`, which means the desktop
 * order is exactly the DOM order. Below `xl` the rail is `display: contents` and
 * `CONTROL_ROOM_ORDER` places the same children in the phone/tablet stack.
 */

const webRoot = join(__dirname, "../..");
const pageSource = readFileSync(
	join(webRoot, "app/[locale]/(dashboard)/dashboard/page.tsx"),
	"utf8",
);
const railSource = pageSource.slice(
	pageSource.indexOf("<ControlRoomRail"),
	pageSource.indexOf("</ControlRoomRail>"),
);

/** The rail's DOM order, top to bottom, from the source it is written in. */
const DESKTOP_ORDER = [
	"header",
	"feedNow",
	"feedSelection",
	"device",
	"water",
	"pond",
	"advisorSummary",
	"advisorFull",
	"growOut",
	"feedings",
	"biomass",
	"stats",
	"controller",
	"alerts",
] as const;

/** The stacked order below `xl` (#990), for the whole room. */
const MOBILE_ORDER = [
	"alert",
	"header",
	"feedNow",
	"feedSelection",
	"device",
	"water",
	"hero",
	"canvas",
	"charts",
	"pond",
	"advisorSummary",
	"advisorFull",
	"growOut",
	"feedings",
	"biomass",
	"stats",
	"controller",
	"alerts",
] as const;

describe("dashboard rail order (#990)", () => {
	it("writes the rail blocks in the required desktop order", () => {
		const positions = DESKTOP_ORDER.map((key) => ({
			key,
			at: railSource.indexOf(`CONTROL_ROOM_ORDER.${key}`),
		}));

		for (const { key, at } of positions) {
			expect(at, `${key} is missing from the rail`).toBeGreaterThanOrEqual(0);
		}

		const sorted = [...positions].sort((a, b) => a.at - b.at).map(({ key }) => key);
		expect(sorted).toEqual([...DESKTOP_ORDER]);
	});

	it("puts the quick feed directly under the greeting and the alerts last", () => {
		const header = railSource.indexOf("CONTROL_ROOM_ORDER.header");
		const feedNow = railSource.indexOf("CONTROL_ROOM_ORDER.feedNow");
		const firstReading = railSource.indexOf("CONTROL_ROOM_ORDER.device");
		const positions = DESKTOP_ORDER.map((key) => railSource.indexOf(`CONTROL_ROOM_ORDER.${key}`));

		expect(feedNow).toBeGreaterThan(header);
		expect(feedNow).toBeLessThan(firstReading);
		// The alerts section is the final rail child.
		expect(Math.max(...positions)).toBe(railSource.indexOf("CONTROL_ROOM_ORDER.alerts"));
	});

	it("keeps the critical offline banner first, separate from the alerts card", () => {
		// The red `role="alert"` banner is not the Alerts panel: it stays at the
		// very top of the stacked page so an offline feeder is never buried.
		expect(pageSource).toContain(
			'className={cn(CONTROL_ROOM_ORDER.alert, "lg:hidden", CONTROL_ROOM_MOBILE_BAND)}',
		);
		expect(CONTROL_ROOM_ORDER.alert).toBe("order-[1] xl:order-none");
		expect(CONTROL_ROOM_ORDER.alerts).toBe("order-[18] xl:order-none");
	});

	it("stacks the phone layout in the required order", () => {
		const expected = Object.fromEntries(
			MOBILE_ORDER.map((key, index) => [key, `order-[${index + 1}] xl:order-none`]),
		);

		expect(CONTROL_ROOM_ORDER).toEqual(expected);
	});

	it("keeps every rail child in DOM order on wide screens", () => {
		for (const [, value] of Object.entries(CONTROL_ROOM_ORDER)) {
			expect(value).toContain("xl:order-none");
		}
	});
});
