# CICT Building A feeder: pin map and component health (2026-10-28)

Unit: Device ID `68:09:47:25:E1:80`, chip MAC `70:4B:CA:45:FB:54`, AP `PakaonAI-E180`,
reflashed 2026-10-28 from `develop` with the then-named `esp32dev-relay5` build (now
`esp32dev-gpio5`, relay on GPIO 5).
Visual wiring map: https://claude.ai/artifact/RghPSrLuspqU7heBFHqpdy

## Relay pin and hardware variant (single source of truth)

A relay pin belongs to the physical unit, not to the ESP32 board. Firmware built for the
other pin still boots, heartbeats and reports feeds, but never closes the relay. The build
environment therefore names the wiring, and the signed OTA manifest must name the same
variant:

| Unit | Relay GPIO | PlatformIO environment | OTA variant |
|---|---|---|---|
| CICT Building A `68:09:47:25:E1:80` | **5** | `esp32dev-gpio5` | `gpio5` |
| Reference / bench board | **25** | `esp32dev-gpio25` | `gpio25` |

Build the field unit with the copy-pasteable command
`pio run -d firmware -e esp32dev-gpio5` (add `-t upload` only with owner approval).
`firmware/platformio.ini` is the only place the pin is defined: each environment sets
`-DRELAY_PIN` and `-DFW_HW_VARIANT`, `firmware-main.ino` static_asserts that the pair
agrees, and `apps/web/lib/__tests__/firmware-hardware-variant.test.ts` guards the mapping.

The OTA manifest carries `variant` and `relay_gpio`. A unit refuses an image whose pair
does not match its own provisioned variant, reports `ota_refusal = variant_mismatch` in
the heartbeat `diag`, and the device page shows it together with `hw_variant` and
`relay_gpio`. If a USB flash installs the other variant, the unit keeps the provisioned
value, sets `hw_variant_ok = false`, locks the relay off, refuses doses with
`hardware_variant_mismatch`, and blocks OTA checks until the correct image is flashed. A
factory reset (GPIO 16, 10 s) clears `hw_variant` for a deliberate rewire. `docs/runbook.md`
links here instead of repeating a pin.

## Pin map (firmware 1.7.0 on develop; lamps are firmware 1.8.0)

The status-lamp rows (GPIO 18 and 26) and the acknowledge tap on GPIO 17 exist only from
firmware **1.8.0** (PR #422). A unit still on 1.7.0 ignores those pins, so the blue and
yellow LEDs stay dark (the white and green ones work in hardware). The full
lamp behaviour, driver wiring and fault list are in `firmware/README.md` → **Machine
status interface (firmware 1.8.0)**; this table is the one place the pins of this unit are
listed together.

| GPIO | Connects to | Notes |
|---|---|---|
| 5 | Relay IN | This unit only (`esp32dev-gpio5`). Reference build `esp32dev-gpio25` uses GPIO 25. HIGH = ON |
| 23 | Feed button → GND | Press = LOW; dispenses the button dose; hold 5 s at boot = Wi-Fi reset |
| 17 | Wi-Fi reset button → GND | Hold 5 s; keeps Device ID and token. 1.8.0: a tap (< 5 s) acknowledges a latched fault |
| 16 | Factory reset button → GND | Hold 10 s; clears Wi-Fi, Device ID and token |
| 21 / 22 | DS3231 SDA / SCL | RTC for offline schedules |
| 32 | DS18B20 DATA | 4.7 kΩ pull-up to 3V3 |
| 27 | HC-SR04 TRIG | Moved from GPIO 12 (strapping pin) on 2026-10-31; needs the matching firmware reflash. 10 kΩ pull-down optional |
| 14 | HC-SR04 ECHO | 1 kΩ / 2 kΩ divider (5 V → 3.3 V) |
| 18 | FAULT lamp (yellow): LED + 200 Ω to GND | 1.8.0. HIGH = on. Solid while a fault is latched; a tap on GPIO 17 acknowledges once the cause is gone |
| 26 | WI-FI lamp (blue): LED + 100 Ω to GND | 1.8.0. Solid = joined the saved network, 1 Hz blink = setup portal, off = not connected |
| — | POWER lamp (white) | No GPIO: 5 V rail + 330 Ω, always on in hardware |
| — | FEEDING lamp (green) | No GPIO: LED + 200 Ω tapped onto the relay control line (GPIO 5 here), so it follows the relay |
| 5V / GND | Buck converter (12 V → 5 V) | 12 V feeds the relay coil and the buck; the relay contacts switch the **220 V AC** motor and blower (see Actuator and mains wiring) |

Wiring as proven on the bench (`firmware/bench/led-bench-test`, 2026-10-31): each LED has
a series resistor to GND, longer leg (anode) toward the resistor. The green LED is a
parallel tap on the relay line at the ESP32 pin, so it reflects *relay energized* and blips
with the GPIO 5 boot glitch; label it FEED or RELAY. Blue is dim on 3.3 V even at 100 Ω.
Keep the LED leads away from the GPIO 23 button line and the motor/relay wiring. Lamps are a
notice, not an interlock. Status on this unit: bench-verified with the bench sketch only;
not yet seen running 1.8.0 (2026-10-31).

## Actuator and mains wiring (recorded 2026-12-08)

The dispensing load is **220 V AC**, not a low-voltage DC motor. Recorded from the physical unit
by the owner; this supersedes the earlier 12 V assumption in this document and in
`firmware/README.md`.

| Item | Value |
|---|---|
| Motor | 220 V AC, **M206-42**, 6 W speed-control gear motor, run through its own controller box |
| Blower | 220 V AC, **switched by the same relay** as the motor |
| Relay | Songle **SLA-05VDC-SL-C**, SPDT, contact rating **10 A 250 VAC** (datasheet) |
| Relay coil supply | fed from the **12 V** rail; the `05VDC` part is a **5 V coil** — see the open checks below |
| Supplies | 220 V AC mains to the relay contacts; 12 V adapter → relay coil and 12 V→5 V buck → ESP32 5 V |
| Snubber / MOV | **none fitted** |
| Flyback diode | **none fitted** — and not applicable: the load is AC, so an RC snubber or MOV is the correct device |
| Protective earth / RCD | **none** |
| Enclosure | plastic; mains terminals covered |
| Bulk capacitor on 5 V | none |
| Button pull-up | 10 kΩ to 3V3; **no 100 nF** fitted |

### Known gaps

1. **The coil is a 5 V part on a 12 V rail.** Either the fitted relay is `SLA-12VDC-SL-C`, or the
   coil is over-driven (~171 mA / ~2.1 W versus ~71 mA / ~0.36 W rated), or the board regulates its
   own coil supply. Unverified.
2. **No snubber across the contacts** while switching two inductive AC loads. Arcing at every
   switch-off is the most likely source of the EMI behind the phantom button feeds documented below.
3. **No earth and no RCD** on a mains-carrying plastic enclosure.
4. **No bulk capacitance** on the 5 V rail, on a board that shares a supply with a switching relay.

### Open checks

- Read the relay marking: `SLA-05VDC-SL-C` or `SLA-12VDC-SL-C`.
- Confirm what drives the coil (transistor, optocoupler or relay module). A GPIO cannot source even
  the 71 mA of a 5 V coil.
- Confirm whether the relay switches **mains into** the motor controller, or the controller's
  **output to the motor**. The first is the safe design; the second opens a controlled waveform
  under load.

## Component health

Boot log (other session) plus server-side telemetry (this check, 12:05 Manila):

| Component | Pin | Status | Evidence |
|---|---|---|---|
| DS18B20 water temp | 32 | OK | `[INIT] DS18B20 temperature probe initialized`; server reads **30.6 °C**, `waterTempOk = true`, updated 12:05 |
| HC-SR04 hopper level | 12 / 14 (27 / 14 after the 2026-10-31 move) | **OK (confirmed from the server)** | Serial prints no values, but ingest stored distance **25.6 cm → 17.5 %** (empty 30 cm, full 5 cm: (30 − 25.6) / 25 = 17.5 %), updated 12:05; a `pellet_refilled` event at 11:46 (17.5 % → 21.1 %) shows the reading follows the hopper |
| DS3231 RTC | 21 / 22 | OK | No `[WARN] RTC not found`; `[NTP] RTC synced` |
| Feed button | 23 | OK, but **phantom presses** | `[INIT] Feed button GPIO23: falling-edge interrupt…`; see below |
| Reset buttons | 16 / 17 | OK | `[RESET] Buttons ready`; Wi-Fi reset confirmed by Jeff |
| Relay | 5 | OK | `[INIT] Relay on GPIO 5 (active HIGH)`; feeds dispense |
| Wi-Fi / server | — | OK | `[READY] … online`, `[POST] 204`; `lastSeenAt` current |

## Open hardware issue: phantom button feeds

21 feeds between 11:09 and 11:52 Manila, all `source = button`, 80 g each, with no
server feed request. They arrive in pairs or triples ~20 s apart, which is one 80 g
dispense: a new "press" registers as the relay and motor switch off. The likely cause
is switching noise coupling into the button line (internal pull-up only, long wire).

Hardware fix (to do): 10 kΩ GPIO 23 → 3V3, 100 nF GPIO 23 → GND at the pin, an RC
snubber (or MOV) across the relay contacts, and button wires twisted and kept away
from the motor/relay wiring. Recommended: 470–1000 µF on the 5 V rail, 100 nF on
GPIO 16/17. A firmware guard is built in 1.5.3 (press must stay LOW ≥ 50 ms; edges
ignored during a dispense and for 2 s after; one button dispense per 30 s) — see
`firmware/README.md` → **Firmware 1.5.3 button guard**. The hardware fix is still
recommended: the guard removes the symptom, not the noise.
