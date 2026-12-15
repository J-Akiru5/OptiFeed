#!/usr/bin/env node
/*
  PakaonAI offline control - Plan A self-check (issue #1052).

  Run on a laptop or phone terminal joined to the feeder's hotspot
  (PakaonAI-Feeder, http://192.168.4.1) with the motor disconnected or the
  hopper empty. Zero dependencies (Node >= 22.5 built-in fetch).

  It verifies the Plan A checklist from the issue:
    1. Status answers within 2 seconds
    2. A feed without the device key is rejected
    3. A 1,001 g request is rejected
    4. The same request ID sent twice feeds once
    5. Stop halts a running feed
    6. The daily limit blocks further feeding
    7. History is still there after a restart
*/

import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";

const CHECKLIST = [
	"Status answers within 2 seconds",
	"A feed without the key is rejected",
	"A 1,001 g request is rejected",
	"The same request ID sent twice feeds once",
	"Stop halts a running feed",
	"The daily limit blocks further feeding",
	"History is still there after a restart",
];

function usage() {
	console.log(`PakaonAI offline control self-check (Plan A, issue #1052)

Usage:
  node scripts/offline/self-check.mjs --key <device-key> [options]
  node scripts/offline/self-check.mjs --verify-history-id <request-id> [options]

Options:
  --base <url>             Feeder base URL (default: http://192.168.4.1)
  --key <key>              Device key (or env PAKAONAI_OFFLINE_KEY / OFFLINE_DEVICE_KEY)
  --skip-restart           Skip the interactive restart check (history-restart is reported SKIP)
  --verify-history-id <id> Check that a history request ID survived a manual restart, then exit
  --daily-cap-g <g>        Optional hopper_capacity_g used temporarily for the daily-limit test
  --timeout-ms <ms>        Network timeout per request (default: 5000)
  --help                   Show this help

Safety:
  Run with the motor disconnected or the hopper empty. Self-check feeds count
  toward the feeder's daily gram total. The daily-limit test may temporarily
  set hopper_capacity_g through PUT /api/schedule and restores it afterwards.`);
}

function parseArgs(argv) {
	const options = {
		base: "http://192.168.4.1",
		key: process.env.PAKAONAI_OFFLINE_KEY || process.env.OFFLINE_DEVICE_KEY || "",
		skipRestart: false,
		verifyHistoryId: "",
		dailyCapG: 0,
		timeoutMs: 5000,
		help: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			const value = argv[++i];
			if (value === undefined) throw new Error(`Missing value for ${arg}`);
			return value;
		};
		switch (arg) {
			case "--base":
				options.base = next().replace(/\/+$/, "");
				break;
			case "--key":
				options.key = next();
				break;
			case "--skip-restart":
				options.skipRestart = true;
				break;
			case "--verify-history-id":
				options.verifyHistoryId = next();
				break;
			case "--daily-cap-g":
				options.dailyCapG = Number(next());
				if (!Number.isFinite(options.dailyCapG) || options.dailyCapG <= 0) {
					throw new Error("--daily-cap-g must be a positive number");
				}
				break;
			case "--timeout-ms":
				options.timeoutMs = Number(next());
				if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
					throw new Error("--timeout-ms must be a positive number");
				}
				break;
			case "--help":
			case "-h":
				options.help = true;
				break;
			default:
				throw new Error(`Unknown option: ${arg}`);
		}
	}
	return options;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeClient(options) {
	async function request(method, path, body, extra = {}) {
		const headers = {};
		if (body !== undefined) headers["Content-Type"] = "application/json";
		if (extra.key !== false && options.key) headers["X-Device-Key"] = options.key;
		const started = performance.now();
		let response;
		try {
			response = await fetch(`${options.base}${path}`, {
				method,
				headers,
				body: body !== undefined ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(extra.timeoutMs ?? options.timeoutMs),
			});
		} catch (error) {
			throw new Error(`${method} ${path} failed: ${error?.message || error}`);
		}
		const ms = performance.now() - started;
		const text = await response.text();
		let json = null;
		try {
			json = text ? JSON.parse(text) : {};
		} catch {
			json = { raw: text };
		}
		return { status: response.status, ok: response.ok, json, ms };
	}
	return { request };
}

function backendCheck(body, expectedStatuses, expectedReason) {
	if (!expectedStatuses.includes(body.status)) {
		throw new Error(
			`expected HTTP ${expectedStatuses.join("/")}, got ${body.status}: ${JSON.stringify(body.json)}`,
		);
	}
	if (expectedReason) {
		const reason = body.json?.reason || body.json?.error || "";
		if (reason !== expectedReason) {
			throw new Error(
				`expected reason "${expectedReason}", got "${reason}": ${JSON.stringify(body.json)}`,
			);
		}
	}
}

async function fetchStatus(client) {
	const status = await client.request("GET", "/api/status", undefined, {
		key: false,
		timeoutMs: 4000,
	});
	if (status.status !== 200 || !status.json?.ok) {
		throw new Error(`GET /api/status -> ${status.status}: ${JSON.stringify(status.json)}`);
	}
	return status;
}

async function waitForIdle(client, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const status = await fetchStatus(client);
		if (!status.json.feeder_active) return status.json;
		await sleep(150);
	}
	throw new Error("feeder did not return to idle in time");
}

async function fetchHistory(client) {
	const history = await client.request("GET", "/api/history", undefined, {
		key: false,
		timeoutMs: 5000,
	});
	if (history.status !== 200 || !history.json?.ok) {
		throw new Error(`GET /api/history -> ${history.status}: ${JSON.stringify(history.json)}`);
	}
	return Array.isArray(history.json.entries) ? history.json.entries : [];
}

async function verifyHistoryId(client, id) {
	const history = await fetchHistory(client);
	const found = history.some((entry) => entry.request_id === id);
	if (!found) {
		throw new Error(`history has no entry with request_id ${id}`);
	}
	return history;
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		usage();
		return 0;
	}
	const client = makeClient(options);

	if (options.verifyHistoryId) {
		await verifyHistoryId(client, options.verifyHistoryId);
		console.log(`PASS  History contains request ID ${options.verifyHistoryId} after restart`);
		return 0;
	}

	if (!options.key) {
		usage();
		console.error("\nERROR: --key <device-key> is required (or set PAKAONAI_OFFLINE_KEY).");
		return 2;
	}

	const results = new Array(CHECKLIST.length).fill(null);
	const record = (index, ok, detail) => {
		results[index] = { ok, detail };
		const label = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
		console.log(`${label.padEnd(4)}  ${CHECKLIST[index]}${detail ? ` - ${detail}` : ""}`);
	};

	let initialStatus = null;
	let lastAcceptedAt = 0;
	let markerRequestId = "";
	let minGapMs = 10_000;

	const waitMinGap = async () => {
		if (!lastAcceptedAt) return;
		const remaining = lastAcceptedAt + minGapMs + 300 - Date.now();
		if (remaining > 0) await sleep(remaining);
	};

	let failed = false;
	const run = async (index, fn) => {
		try {
			const outcome = await fn();
			if (outcome && typeof outcome === "object" && outcome.skipped) {
				record(index, null, outcome.detail || "");
				return;
			}
			record(index, true, outcome || "");
		} catch (error) {
			failed = true;
			record(index, false, error?.message || String(error));
		}
	};

	// 1. Status answers within 2 seconds.
	await run(0, async () => {
		const status = await client.request("GET", "/api/status", undefined, {
			key: false,
			timeoutMs: 2000,
		});
		if (status.status !== 200 || !status.json?.ok) {
			throw new Error(`HTTP ${status.status}`);
		}
		if (
			typeof status.json.feeder !== "object" ||
			typeof status.json.hopper !== "object" ||
			typeof status.json.clock !== "object"
		) {
			throw new Error("response is missing feeder/hopper/clock objects");
		}
		if (status.ms > 2000) throw new Error(`answered in ${status.ms.toFixed(0)} ms`);
		initialStatus = status.json;
		minGapMs = Math.max(1000, Number(status.json.limits?.min_dispense_gap_s || 10) * 1000);
		return `${status.ms.toFixed(0)} ms`;
	});

	if (!initialStatus) {
		console.error(
			"\nCannot continue: /api/status did not answer. Join PakaonAI-Feeder and check http://192.168.4.1.",
		);
		return 1;
	}

	const gps = Number(initialStatus.limits?.grams_per_second || 4) || 4;
	const minPulseMs = Number(initialStatus.limits?.min_pulse_ms || 250) || 250;
	const maxDispenseMs = Number(initialStatus.limits?.max_dispense_ms || 300_000) || 300_000;
	const minPulseGrams = (minPulseMs / 1000) * gps;
	const smallGrams = Math.max(1, Math.ceil(minPulseGrams * 1.2));
	const maxChunkGrams = Math.max(1, Math.min(1000, Math.floor((gps * maxDispenseMs) / 1000)));

	// 2. Feed without the key is rejected.
	await run(1, async () => {
		const id = `selfcheck-nokey-${randomUUID()}`;
		const response = await client.request(
			"POST",
			"/api/feed",
			{ grams: smallGrams, request_id: id },
			{ key: false },
		);
		backendCheck(response, [401, 403]);
		const status = await fetchStatus(client);
		if (status.json.feeder_active) throw new Error("a feed started without the key!");
		return `HTTP ${response.status}, reason ${response.json?.reason || response.json?.error}`;
	});

	// 3. A 1,001 g request is rejected.
	await run(2, async () => {
		const id = `selfcheck-1001-${randomUUID()}`;
		const response = await client.request("POST", "/api/feed", { grams: 1001, request_id: id });
		if (response.status >= 200 && response.status < 300) {
			throw new Error(`1,001 g was accepted: ${JSON.stringify(response.json)}`);
		}
		const status = await fetchStatus(client);
		if (status.json.feeder_active) throw new Error("a feed started for the 1,001 g request!");
		return `HTTP ${response.status}, reason ${response.json?.reason || response.json?.error}`;
	});

	// 4. The same request ID sent twice feeds once.
	await run(3, async () => {
		await waitMinGap();
		const id = `selfcheck-dup-${randomUUID()}`;
		const payload = { grams: smallGrams, request_id: id };
		const first = await client.request("POST", "/api/feed", payload);
		if (first.status !== 200 || first.json?.accepted !== true || first.json?.duplicate === true) {
			throw new Error(
				`first request was not accepted: HTTP ${first.status} ${JSON.stringify(first.json)}`,
			);
		}
		lastAcceptedAt = Date.now();
		const second = await client.request("POST", "/api/feed", payload);
		if (second.status !== 200 || second.json?.duplicate !== true || second.json?.feeds !== 0) {
			throw new Error(
				`repeated ID was not recognised as duplicate: HTTP ${second.status} ${JSON.stringify(second.json)}`,
			);
		}
		await waitForIdle(client, Math.max(10_000, (smallGrams / gps) * 1000 + 5000));
		await sleep(300);
		const history = await fetchHistory(client);
		const count = history.filter((entry) => entry.request_id === id).length;
		if (count !== 1)
			throw new Error(`history has ${count} entries for the repeated ID (expected 1)`);
		markerRequestId = id;
		return `${smallGrams} g accepted once; duplicate:${second.json.duplicate}`;
	});

	// 5. Stop halts a running feed.
	await run(4, async () => {
		await waitMinGap();
		const stopGrams = Math.min(1000, Math.max(smallGrams, Math.ceil(gps * 3)));
		if ((stopGrams / gps) * 1000 > maxDispenseMs)
			throw new Error(`stop test dose exceeds the ${maxDispenseMs} ms cap`);
		const id = `selfcheck-stop-${randomUUID()}`;
		const feed = await client.request("POST", "/api/feed", { grams: stopGrams, request_id: id });
		if (feed.status !== 200 || feed.json?.accepted !== true) {
			throw new Error(
				`stop-test feed not accepted: HTTP ${feed.status} ${JSON.stringify(feed.json)}`,
			);
		}
		lastAcceptedAt = Date.now();
		let active = false;
		for (let i = 0; i < 20; i++) {
			const status = await fetchStatus(client);
			if (status.json.feeder_active) {
				active = true;
				break;
			}
			await sleep(50);
		}
		if (!active) throw new Error("feeder was not active when stop was sent");
		const stopStarted = performance.now();
		const stop = await client.request("POST", "/api/stop", {});
		if (stop.status !== 200 || stop.json?.stopped !== true) {
			throw new Error(`POST /api/stop -> HTTP ${stop.status} ${JSON.stringify(stop.json)}`);
		}
		await waitForIdle(client, 2000);
		const elapsed = performance.now() - stopStarted;
		if (elapsed > 2000) throw new Error(`stop took ${elapsed.toFixed(0)} ms`);
		await sleep(300);
		const history = await fetchHistory(client);
		const entry = history.find((item) => item.request_id === id);
		if (entry?.stopped !== true) {
			throw new Error("stopped feed was not recorded as stopped in history");
		}
		markerRequestId = id;
		return `halted in ${elapsed.toFixed(0)} ms`;
	});

	// 6. The daily limit blocks further feeding.
	await run(5, async () => {
		await waitMinGap();
		let status = (await fetchStatus(client)).json;
		let limit = Number(
			status.limits?.effective_daily_limit_g ?? status.limits?.daily_limit_g ?? 5000,
		);
		let used = Number(status.limits?.daily_grams_dispensed || 0);
		let remaining = Math.max(0, limit - used);
		let originalCap = null;
		let changedCap = false;

		// #1049: 0 means unlimited; the offline hotspot cannot force a finite
		// cap from the schedule when the device is configured unlimited.
		if (status.limits?.daily_unlimited === true || limit <= 0) {
			return {
				skipped: true,
				detail:
					"daily limit is unlimited (0); configure a finite daily limit and rerun to test this check",
			};
		}

		const schedule = await client.request("GET", "/api/schedule", undefined, { key: false });
		if (schedule.status === 200 && schedule.json?.ok) {
			const cap = Number(schedule.json.schedule?.hopper_capacity_g || 0);
			originalCap = cap > 0 ? cap : null;
		}

		if (remaining > 0) {
			if (remaining > maxChunkGrams) {
				const chunk = Math.max(
					Math.ceil(minPulseGrams * 1.2),
					Math.min(maxChunkGrams, options.dailyCapG || 100),
				);
				let targetCap = Math.min(50000, Math.ceil(used) + chunk);
				if (options.dailyCapG > 0) targetCap = Math.min(targetCap, options.dailyCapG);
				const put = await client.request("PUT", "/api/schedule", { hopper_capacity_g: targetCap });
				backendCheck(put, [200]);
				changedCap = true;
				status = (await fetchStatus(client)).json;
				limit = Number(
					status.limits?.effective_daily_limit_g ?? status.limits?.daily_limit_g ?? 5000,
				);
				used = Number(status.limits?.daily_grams_dispensed || 0);
				remaining = Math.max(0, limit - used);
				if (status.limits?.daily_unlimited === true || limit <= 0) {
					throw new Error("setting hopper_capacity_g did not lower the daily limit");
				}
			}
			if (remaining > maxChunkGrams + 0.001) {
				throw new Error(
					`daily limit ${limit} g still has ${remaining.toFixed(1)} g remaining (max request ${maxChunkGrams} g)`,
				);
			}
			if (remaining > 0) {
				const durationMs = (remaining / gps) * 1000;
				if (durationMs < minPulseMs) {
					throw new Error(
						`daily remaining ${remaining.toFixed(2)} g is below the motor minimum pulse`,
					);
				}
				const fillId = `selfcheck-daily-fill-${randomUUID()}`;
				const fill = await client.request("POST", "/api/feed", {
					grams: Number(remaining.toFixed(3)),
					request_id: fillId,
				});
				if (fill.status !== 200 || fill.json?.accepted !== true) {
					throw new Error(
						`daily-fill feed not accepted: HTTP ${fill.status} ${JSON.stringify(fill.json)}`,
					);
				}
				lastAcceptedAt = Date.now();
				await client.request("POST", "/api/stop", {});
				await waitForIdle(client, 3000);
			}
		}

		const rejectId = `selfcheck-daily-reject-${randomUUID()}`;
		const rejected = await client.request("POST", "/api/feed", { grams: 1, request_id: rejectId });
		if (rejected.status >= 200 && rejected.status < 300) {
			throw new Error(`feed after the daily limit was accepted: ${JSON.stringify(rejected.json)}`);
		}
		const reason = rejected.json?.reason || rejected.json?.error || "";
		if (reason !== "daily_gram_cap_exceeded") {
			throw new Error(`expected daily_gram_cap_exceeded, got "${reason}": HTTP ${rejected.status}`);
		}
		if (changedCap) {
			const restore = await client.request("PUT", "/api/schedule", {
				hopper_capacity_g: originalCap,
			});
			backendCheck(restore, [200]);
		}
		return `limit ${limit} g, used ${used.toFixed(1)} g, rejected with ${reason}`;
	});

	// 7. History is still there after a restart.
	if (options.skipRestart) {
		try {
			if (!markerRequestId) throw new Error("no marker request ID from earlier checks");
			await verifyHistoryId(client, markerRequestId);
			record(6, null, `skipped; after restart run --verify-history-id ${markerRequestId}`);
		} catch (error) {
			failed = true;
			record(6, false, error?.message || String(error));
		}
	} else {
		await run(6, async () => {
			if (!markerRequestId) throw new Error("no marker request ID from earlier checks");
			await verifyHistoryId(client, markerRequestId);
			if (!process.stdin.isTTY) {
				throw new Error(
					`manual restart required; rerun with --verify-history-id ${markerRequestId} after restarting the feeder`,
				);
			}
			console.log(
				`\nRestart the feeder now (power-cycle it or press reset). Marker request ID: ${markerRequestId}`,
			);
			await new Promise((resolve) => {
				const rl = createInterface({ input: process.stdin, output: process.stdout });
				rl.question("Press Enter once the feeder is back up... ", () => {
					rl.close();
					resolve();
				});
			});
			const deadline = Date.now() + 60_000;
			let lastError = null;
			while (Date.now() < deadline) {
				try {
					await fetchStatus(client);
					const history = await verifyHistoryId(client, markerRequestId);
					return `marker ${markerRequestId.slice(0, 8)} still in history (${history.length} entries)`;
				} catch (error) {
					lastError = error;
					await sleep(1000);
				}
			}
			throw new Error(
				`feeder/history did not return after restart: ${lastError?.message || "timeout"}`,
			);
		});
	}

	console.log("\nSummary:");
	for (let i = 0; i < CHECKLIST.length; i++) {
		const result = results[i];
		const label = !result ? "NOT RUN" : result.ok === null ? "SKIP" : result.ok ? "PASS" : "FAIL";
		console.log(`  [${label}] ${CHECKLIST[i]}`);
	}
	if (failed) return 1;
	return 0;
}

main()
	.then((code) => {
		process.exitCode = code;
	})
	.catch((error) => {
		console.error(`ERROR: ${error?.message || error}`);
		process.exitCode = 1;
	});
