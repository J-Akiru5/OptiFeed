# Offline control self-check (Plan A, issue #1052)

Runs on a laptop (Node.js ≥ 22.5, no dependencies) joined to the feeder's
offline hotspot **`PakaonAI-Feeder`**. Use HTTP, not HTTPS:
`http://192.168.4.1`.

> **Bench safety:** disconnect the motor or empty the hopper before running.
> The script's test feeds count toward the feeder's daily gram total. The
> daily-limit check may temporarily change `hopper_capacity_g` through
> `PUT /api/schedule` and restores the previous value afterwards.

## Get the device key

The 32-character local control key is printed at boot on serial (115200 baud):

```
[OFFLINE] Local control key: <32 hex chars>
```

It is also shown in the setup page footer (`PakaonAI-XXXX` setup AP, or
`/setup` on the offline hotspot). Enter it in the dashboard at
`http://192.168.4.1`, or pass it to this script.

## Enter hotspot mode

- A provisioned unit with no reachable Wi-Fi opens **`PakaonAI-Feeder`**
  automatically after five failed station joins.
- To toggle it manually, hold the Wi-Fi reset button (GPIO 17) for 2–5 s and
  release. A tap (< 2 s) still acknowledges faults; holding to 5 s still resets
  Wi-Fi and reboots into the `PakaonAI-XXXX` setup AP.
- On the offline hotspot `/` is the embedded dashboard and `/setup` is still the
  Wi-Fi/identity setup form.

## Run

```bash
# join PakaonAI-Feeder first, then:
node scripts/offline/self-check.mjs --key <device-key>

# or pass the key in the environment:
PAKAONAI_OFFLINE_KEY=<device-key> node scripts/offline/self-check.mjs
```

The script checks the issue's Plan A self-check list:

1. Status answers within 2 seconds (`GET /api/status`, 2 s timeout).
2. A feed without `X-Device-Key` is rejected.
3. A 1,001 g request is rejected.
4. The same request ID sent twice feeds once and has one history entry.
5. `POST /api/stop` halts a running feed within 2 seconds.
6. The daily limit rejects further feeding with `daily_gram_cap_exceeded`.
   Skipped with an explanation when the device's configured daily limit is
   unlimited (`0`, #1049), because the offline API cannot impose a finite cap.
7. History still contains the marker request ID after a restart.

For check 7 the script prompts you to power-cycle/reset the feeder, then waits
for it to answer and verifies the marker request ID is still in
`GET /api/history`. To split that into two manual steps (or run unattended):

```bash
# first run without the restart prompt:
node scripts/offline/self-check.mjs --key <device-key> --skip-restart
# restart the feeder manually, join PakaonAI-Feeder again if needed, then:
node scripts/offline/self-check.mjs --verify-history-id <request-id>
```

The first run prints the marker request ID(s) when a check fails or skips the
restart check. `--verify-history-id` exits 0 only if that request ID is found.

## What a failure usually means

- **Status timeout / network error:** you are not joined to
  `PakaonAI-Feeder`, the unit is in setup mode on `PakaonAI-XXXX`, or the
  browser/OS is forcing HTTPS.
- **401 `invalid_key`:** the key is from a previous boot/factory reset; read
  the current key from serial or the setup page.
- **`too_soon` / `hourly_limit`:** recent test feeds are inside the configured
  minimum gap or hourly gate; wait and retry (or power-cycle after the daily
  test).
- **`dose_below_min_pulse`:** the computed test dose is below
  `min_pulse_ms` on this calibration; increase `--daily-cap-g` or check the
  unit's `grams_per_second`/`min_pulse_ms`.
