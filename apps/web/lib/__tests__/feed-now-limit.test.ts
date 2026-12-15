import { getFeedNowLimitForDevice } from "@/lib/feed/feed-now-limit";
import { describe, expect, it } from "vitest";

describe("getFeedNowLimitForDevice", () => {
	it("returns no limit now that the daily feed ceiling is removed", async () => {
		await expect(getFeedNowLimitForDevice({ id: "device-1" })).resolves.toBeNull();
	});
});
