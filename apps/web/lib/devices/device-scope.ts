import type { Prisma } from "@prisma/client";

/**
 * The "this feeder is still registered" invariant, in one place.
 *
 * Removing a feeder is a soft unregister: `removeTenantDevice` detaches the
 * device (`pondId = null`) and revokes its credential, and records the removal
 * as a `device_removed` `DeviceStateEvent`. The detachment alone already keeps
 * the unit out of every pond-scoped read, so these filters are the second line:
 * they keep a removed unit out of a device list even if some future path
 * re-attaches it, and they keep `scopedDeviceWhere` from offering it back as
 * movable.
 *
 * One definition matters here: the tenant device lists
 * (`lib/actions/admin.ts`), the pond device pickers (`lib/actions/ponds.ts`) and
 * the removal itself (`lib/actions/admin-devices.ts`) must agree on the same
 * event name, or a list can disagree with the action that wrote it.
 */
export const DEVICE_REMOVED_EVENT = "device_removed";

/** `EnergyDevice` filter matching every device that has not been removed. */
export const NOT_REMOVED: Prisma.EnergyDeviceWhereInput = {
	stateEvents: { none: { eventType: DEVICE_REMOVED_EVENT } },
};
