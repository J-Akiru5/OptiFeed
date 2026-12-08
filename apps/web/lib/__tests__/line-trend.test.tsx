import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * The shared line chart must accept a gap-aware series (issue #947/hopper
 * history): a day without a sensor reading is a blank in the accessible table,
 * not a zero, and `markLatest` labels the newest real observation.
 */

vi.mock("recharts", async () => {
	const React = await import("react");
	const passthrough = ({ children }: { children?: React.ReactNode }) =>
		React.createElement(React.Fragment, null, children);
	return {
		ResponsiveContainer: passthrough,
		LineChart: ({
			children,
			margin,
		}: {
			children?: React.ReactNode;
			margin?: { top?: number; right?: number };
		}) =>
			React.createElement(
				"span",
				{
					"data-testid": "line-chart",
					"data-margin-top": String(margin?.top ?? ""),
					"data-margin-right": String(margin?.right ?? ""),
				},
				children,
			),
		CartesianGrid: () => null,
		Line: ({
			connectNulls,
			strokeDasharray,
			tooltipType,
		}: {
			connectNulls?: boolean;
			strokeDasharray?: string;
			tooltipType?: string;
		}) =>
			React.createElement("span", {
				"data-testid": "line",
				"data-connect-nulls": String(connectNulls),
				"data-dash": strokeDasharray ?? "",
				"data-tooltip-type": tooltipType ?? "",
			}),
		Tooltip: () => null,
		XAxis: () => null,
		YAxis: ({ domain }: { domain?: unknown }) =>
			React.createElement("span", {
				"data-testid": "y-axis",
				"data-domain": JSON.stringify(domain),
			}),
		ReferenceDot: ({ label }: { label?: { value?: string; position?: string } }) =>
			React.createElement(
				"span",
				{ "data-testid": "latest-dot", "data-position": label?.position },
				label?.value,
			),
	};
});

import { LineTrend } from "@/components/charts/line-trend";

const LABELS = { period: "Date", value: "Level", name: "Series", empty: "Nothing to plot" };

describe("LineTrend", () => {
	it("renders a gap as a blank table cell and marks the newest reading", () => {
		const html = renderToStaticMarkup(
			<LineTrend
				title="Hopper level"
				summary="Hopper level history"
				labels={LABELS}
				points={[
					{ label: "2026-11-11", value: 38.4 },
					{ label: "2026-11-12", value: null },
					{ label: "2026-11-19", value: 47.9 },
				]}
				unit="%"
				decimals={1}
				markLatest
			/>,
		);

		expect(html).toContain("<td>—</td>");
		expect(html).toContain("47.9 %");
	});

	it("puts the latest value above the dot, not beside it", () => {
		const html = renderToStaticMarkup(
			<LineTrend
				title="Hopper level"
				summary="Hopper level history"
				labels={LABELS}
				points={[
					{ label: "2026-12-04", value: 58.7 },
					{ label: "2026-12-06", value: 58.7 },
					{ label: "2026-12-08", value: 58.7 },
				]}
				unit="%"
				decimals={1}
				markLatest
			/>,
		);

		expect(html).toContain('data-position="top"');
		expect(html).toContain('data-margin-top="24"');
		expect(html).toContain('data-margin-right="28"');
	});

	it("shows the empty label when every bucket is a gap", () => {
		const html = renderToStaticMarkup(
			<LineTrend
				title="Hopper level"
				summary="Hopper level history"
				labels={LABELS}
				points={[
					{ label: "2026-11-18", value: null },
					{ label: "2026-11-19", value: null },
				]}
			/>,
		);

		expect(html).toContain(LABELS.empty);
	});

	it("keeps gaps broken by default and connects them only when asked", () => {
		const points = [
			{ label: "2026-11-19 09:00", value: 30 },
			{ label: "2026-11-19 10:00", value: null },
			{ label: "2026-11-19 11:00", value: 31 },
		];

		const broken = renderToStaticMarkup(
			<LineTrend title="Temperature" summary="Temperature" labels={LABELS} points={points} />,
		);
		expect(broken).toContain('data-connect-nulls="false"');

		const connected = renderToStaticMarkup(
			<LineTrend
				title="Temperature"
				summary="Temperature"
				labels={LABELS}
				points={points}
				connectGaps
			/>,
		);
		expect(connected).toContain('data-connect-nulls="true"');
	});

	it("bridges gaps with a dashed line while the solid line stays broken", () => {
		const points = [
			{ label: "2026-12-03", value: 62 },
			{ label: "2026-12-04", value: null },
			{ label: "2026-12-06", value: 60.7 },
		];

		const bridged = renderToStaticMarkup(
			<LineTrend
				title="Hopper level"
				summary="Hopper level history"
				labels={LABELS}
				points={points}
				bridgeGaps
			/>,
		);
		expect(bridged).toContain('data-connect-nulls="true"');
		expect(bridged).toContain('data-connect-nulls="false"');
		expect(bridged).toContain('data-dash="4 4"');
		expect(bridged).toContain('data-tooltip-type="none"');

		const connected = renderToStaticMarkup(
			<LineTrend
				title="Hopper level"
				summary="Hopper level history"
				labels={LABELS}
				points={points}
				bridgeGaps
				connectGaps
			/>,
		);
		expect(connected).not.toContain('data-dash="4 4"');
	});

	it("passes a fitted y domain to the axis", () => {
		const html = renderToStaticMarkup(
			<LineTrend
				title="Water temperature"
				summary="Water temperature history"
				labels={LABELS}
				points={[
					{ label: "2026-12-03", value: 27.4 },
					{ label: "2026-12-08", value: 28.1 },
				]}
				unit="°C"
				decimals={1}
				yDomain={[24, 32]}
			/>,
		);

		expect(html).toContain('data-domain="[24,32]"');
	});
});
