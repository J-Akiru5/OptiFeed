# Safe mode: adaptive window and supervised single dose (firmware 1.12.0)

**Status:** implemented on `feat/safe-mode-supervised-override` (base
`origin/develop` 4ad4274, app v1.61.5). Firmware 1.11.0 is the installed field
build; 1.12.0 must be reviewed, built and flashed separately.

## Why this exists

The CICT field unit (MAC `68:09:47:25:E1:80`) hit **35 panic resets on feed
attempts** and latched safe mode. The relay is wired **active-HIGH**
(`RELAY_ACTIVE_LOW=0`) and the firmware configures the pin as a plain output
with no pull-down, so a panic in the middle of a dose can leave the motor
energized until the next boot forces the relay off. Safe mode is the correct
response to that history.

The operational problem is different: while the latch is on, the dashboard has
no way to prove that the auger and relay still work after a repair or a power
fix. The only alternatives were waiting out the 30-minute window or clearing the
latch at the device. This feature adds a deliberately narrow third option: **one
capped dose that never clears the latch**.

## Safety invariants

1. Safe mode remains **on** before, during and after a supervised dose.
2. The reset history, escalation counter and trip record are untouched.
3. **Schedules stay blocked.** No code path re-enables a schedule from an
   override.
4. The dose is capped three ways:
   - server: `SUPERVISED_FEED_GRAMS_MAX` = 100 g (and the normal daily ceiling);
   - firmware grams: `safe_mode_button_feed_g` (default 50 g, envelope 1–500);
   - firmware relay time: `safe_mode_button_max_dispense_ms` (default 15 s,
     envelope 1–30 s).
   The grams recorded and budgeted are the grams the capped relay time can
   actually deliver, never the larger requested number.
5. The motor minimum pulse (`motor_min_pulse_ms`) and the existing hard limits
   (daily cap, gap, hourly ceiling, daily ceiling, busy/OTA guards) still apply.
   A dose that would be shorter than the motor floor is refused, not rounded up.
6. The dashboard path requires `requireWriteAccess`, `control_feeder`, tenant
   ownership, an APPROVED device, a reason of at least 10 characters, and a
   server recovery plan whose `state` is exactly `SAFE_MODE`.
7. The override marker is single-use and request-bound. The firmware accepts
   `safe_mode_override_id` only together with a non-empty `feed_request_id`; the
   server only sends it for the claimed request that has the matching audit row.
8. Nothing on either path can clear safe mode from the dashboard.

## Firmware: adaptive window

| Situation | Base window |
| --- | --- |
| Every recorded abnormal reset is a brownout | `safe_mode_brownout_quiet_s` (default 300 s) |
| Any panic or watchdog (even mixed with a brownout) | `safe_mode_quiet_s` (default 1,800 s) |
| Empty aggregate mask | `safe_mode_quiet_s` (conservative) |

Escalation:

- `initSafetyState()` persists `safe_repeat` in NVS.
- When a trip clears, `leaveSafeMode()` sets `safe_cleared`.
- An abnormal reset while `safe_cleared` is set increments `safe_repeat` and the
  next window is `base × 2^repeats`, capped at `safe_mode_max_quiet_s`
  (default 86,400 s).
- A full `safe_mode_healthy_clear_s` healthy window **after the clear** resets
  `safe_repeat`, removes `safe_cleared`, and clears the reset history. A unit
  that just spent the quiet window latched still has to serve the full healthy
  window before its repeat counter is forgiven (measured from boot when the
  clear happened before a reboot).
- The chosen seconds are persisted in `safe_quiet_s` so a reboot or config
  change mid-trip cannot shorten the lockout.
- `diag.safe_mode_remaining_s` is the rounded-up remaining time (0 when not
  latched). `diag.safe_mode_quiet_s` is not added; the chosen window is in the
  trip event's `quiet_s` and the dashboard can show the exact remaining time
  from the new field.

The cross-field rule `safe_mode_max_quiet_s >= max(safe_mode_quiet_s,
safe_mode_brownout_quiet_s)` rejects the whole config object rather than allowing
a cap that would shorten a base window.

## Firmware: physical button

- A queued press carries the **ISR edge time**, not the time `handleButton()`
  gets to run. This matters because the first press in safe mode triggers a
  blocking refusal report; the second press can still fall inside the window.
- In safe mode, one confirmed press is refused exactly as before.
- Two confirmed presses within `SAFE_MODE_BUTTON_DOUBLE_PRESS_MS` (3 s, compile
  time) arm one `requestSafeModeButtonDispense()`.
- Dose = `min(button_feed_grams, safe_mode_button_feed_g)`; the relay-time cap
  and every gate apply. The existing button cooldown still applies.
- The `feed_dispensed` event carries `safe_mode_override: true` and
  `armed_by: "double_press"`.
- `safeModeActive` is never written by the button path.

## Server: supervised dashboard dose

`requestSupervisedFeed(deviceId, grams, reason)` lives in
`apps/web/lib/actions/device-safety.ts`.

1. Guards: `requireWriteAccess`, `requirePermission("control_feeder")`, tenant
   scope through `pond.ownerId`, APPROVED device, reason 10–500 characters,
   finite grams clamped to 1–100 g.
2. `getDeviceRecoverySafe` must return `state === "SAFE_MODE"`.
3. One Prisma transaction:
   - `createManualFeedRequest(tx, { ..., triggerSource: "safe_mode_override",
     allowSafeMode: true })` — every other guard still runs;
   - `DeviceStateEvent` `safe_mode_override_requested` with metadata
     `{ feedRequestId, grams, reason, requestedBy, at }`.
   The transaction is what guarantees a request can never exist without its
   marker. No Prisma migration: the JSON metadata is the store.
4. `GET /api/feed-command` looks up
   `metadata.feedRequestId == pendingRequest.id` and includes
   `safe_mode_override_id` plus `safe_mode_override_grams` **only** for that
   claimed, non-calibration request.
5. The firmware sees the marker, caps the dose and dispenses. Safe mode stays
   on.
6. `POST /api/ingest` receives `feed_dispensed` with `safe_mode_override: true`
   and `armed_by`. It completes the `FeedRequest` (existing path), stores the
   markers on its `feed_dispensed` state row, and updates the matching
   `safe_mode_override_requested` metadata with `acknowledgedAt`,
   `acknowledgedBy: "device"`, `dispensedGrams` and `armedBy`. That closes the
   audit trail.

A pending request that already exists is never hijacked: the action refuses and
asks the operator to wait for it to expire.

## Dashboard

`DeviceSupervisedFeed` (client component) is rendered on
`/dashboard/settings/hardware` only when:

- `recovery.state === "SAFE_MODE"`;
- the caller has `control_feeder`.

It shows:

- the reported trip reason(s);
- the exact remaining quiet time from `diag.safe_mode_remaining_s`;
- a plain warning that this is one capped dose, the unit stays in safe mode and
  schedules stay blocked;
- a confirmation dialog with a grams field (default
  `safe_mode_button_feed_g` = 50 g, capped at 100 g) and a required reason.

Copy exists in `en`, `tl` and `hil`; the new `tl` strings are in the
machine-draft review queue (`messages/tl.draft-keys.json`).

## Tests

Web (run from `apps/web`):

```bash
pnpm exec vitest run \
  lib/__tests__/device-supervised-feed-action.test.ts \
  lib/__tests__/device-supervised-feed.test.tsx \
  lib/__tests__/feed-command-safe-mode.test.ts \
  lib/__tests__/feed-command.test.ts \
  lib/__tests__/ingest-route.test.ts \
  lib/__tests__/device-recovery-model.test.ts \
  lib/__tests__/firmware-config.test.ts \
  lib/__tests__/i18n-parity.test.ts \
  lib/__tests__/device-recovery-panel.test.tsx \
  lib/__tests__/device-diag.test.ts
```

Firmware (native, **not run on the red build host**):

```bash
pio test -d firmware -e native
```

The new native cases cover base-window selection, escalation, the cap, the
reset-to-base-after-healthy state, `SafeModeWindow::remainingMs`, and the
double-press arm (two-press requirement, window lapse, reset).

## Rollout notes

- Firmware 1.12.0 is a feature release: the heartbeat gains
  `diag.safe_mode_remaining_s`, the poll response gains optional
  `safe_mode_override_id`, and the ingest schema gains two optional
  `feed_dispensed` fields. Older servers strip the new fields and older
  firmware ignores the marker, so the app can ship first.
- The server-side `DIAG_KEYS_MAX` was raised from 32 to 40 so the extra diag key
  (and the expected-sensor flags from the parallel sensor-policy work) are not
  truncated.
- Do not flash from this branch as part of the code review. The parent session
  builds, reviews and flashes separately.
