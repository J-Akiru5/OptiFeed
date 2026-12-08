import { ChartSkeleton } from "@/components/charts/chart-skeleton";
import { Link } from "@/i18n/routing";
import { cn } from "@/lib/utils";
import type { ReactNode } from "react";

/** Column/heading copy a chart needs from the message catalogue. */
export interface ChartLabels {
	period: string;
	value: string;
	name: string;
	empty: string;
	/** Optional extra headings for charts that are not period × value. */
	event?: string;
	detail?: string;
}

export interface ChartProps {
	/** Visible card title. */
	title: string;
	/** Optional link for the title, e.g. the full-history view. */
	titleHref?: string;
	/** Optional link for the plot itself, e.g. the full-history view. */
	plotHref?: string;
	/** Optional second line under the title. */
	description?: string;
	/** Localized text alternative, used as the chart's accessible name. */
	summary: string;
	labels: ChartLabels;
	/**
	 * Card height for the plotting area: a pixel number, or a percentage such as
	 * `"100%"` when the caller sizes the plot area itself (the dashboard does,
	 * through the `ofd-plot` class and the height-based density tiers).
	 */
	height?: ChartHeight;
	className?: string;
	/** Extra classes for the plot area, e.g. the dashboard's `ofd-plot`. */
	plotClassName?: string;
	/** Show the loading skeleton instead of the plot (#629). */
	isLoading?: boolean;
	/** Localized loading label; falls back to the chart title. */
	loadingLabel?: string;
	/** Localized error message; shown instead of the plot (#629). */
	error?: string | null;
}

/** A pixel height, or a percentage of the (CSS-sized) plot area. */
export type ChartHeight = number | `${number}%`;

/**
 * The frame every chart shares (E15):
 *
 * - a visible title (`figcaption`) and one `role="img"` plot area named by the
 *   caller's localized `summary`;
 * - an optional legend / auxiliary list;
 * - a visually hidden table of the exact plotted data, so a screen-reader user
 *   can read the numbers without interpreting the drawing;
 * - one empty state when there is nothing to plot.
 */
export function ChartFrame({
	title,
	titleHref,
	plotHref,
	description,
	summary,
	emptyLabel,
	isEmpty,
	children,
	aux,
	table,
	className,
	plotClassName,
	isLoading = false,
	loadingLabel,
	error = null,
}: {
	title: string;
	titleHref?: string;
	plotHref?: string;
	description?: string;
	summary: string;
	emptyLabel: string;
	isEmpty: boolean;
	children: ReactNode;
	aux?: ReactNode;
	table: ReactNode;
	className?: string;
	plotClassName?: string;
	isLoading?: boolean;
	loadingLabel?: string;
	error?: string | null;
}) {
	const figureClass = cn(
		"flex min-w-0 flex-col rounded-2xl border border-gray-200 bg-white p-5 shadow-sm max-xl:rounded-none max-xl:border-0 max-xl:bg-transparent max-xl:p-0 max-xl:shadow-none max-xl:border-b max-xl:border-[#E6ECE9] max-xl:pb-4 max-xl:last:border-b-0 dark:border-gray-700 dark:bg-gray-900 dark:max-xl:border-gray-800",
		className,
	);
	const titleNode = titleHref ? (
		<Link
			href={titleHref}
			className="underline-offset-2 hover:underline focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] dark:focus-visible:outline-[#8fc0ea]"
		>
			{title}
		</Link>
	) : (
		title
	);

	if (isLoading) {
		return (
			<figure className={figureClass}>
				<figcaption className="text-sm font-black text-[#0A3D62] dark:text-gray-100">
					{titleNode}
					{description ? (
						<p className="mt-0.5 text-xs font-medium text-[#3D5568] dark:text-gray-400">
							{description}
						</p>
					) : null}
				</figcaption>
				<ChartSkeleton label={loadingLabel ?? title} />
			</figure>
		);
	}

	if (error) {
		return (
			<figure className={figureClass}>
				<figcaption className="text-sm font-black text-[#0A3D62] dark:text-gray-100">
					{titleNode}
					{description ? (
						<p className="mt-0.5 text-xs font-medium text-[#3D5568] dark:text-gray-400">
							{description}
						</p>
					) : null}
				</figcaption>
				<div
					role="alert"
					className="mt-4 rounded-xl border border-[#C42B3A]/30 bg-[#FDE8EA] px-4 py-3 text-xs font-bold text-[#C42B3A] dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300"
				>
					{error}
				</div>
			</figure>
		);
	}

	return (
		<figure
			// #476: below `xl` the frame is a flat section, and the hairline plus
			// bottom padding separate it from the next stacked chart. `last:` drops
			// the trailing rule on the final figure.
			className={figureClass}
		>
			<figcaption className="text-sm font-black text-[#0A3D62] dark:text-gray-100">
				{titleNode}
				{description ? (
					<p className="mt-0.5 text-xs font-medium text-[#3D5568] dark:text-gray-400">
						{description}
					</p>
				) : null}
			</figcaption>

			{isEmpty ? (
				<output className="flex flex-1 items-center justify-center py-12 text-center text-sm font-bold text-[#3D5568] dark:text-gray-300">
					{emptyLabel}
				</output>
			) : (
				<>
					{plotHref ? (
						<Link
							href={plotHref}
							aria-label={summary}
							className="mt-4 flex w-full flex-1 cursor-pointer rounded-xl focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0A3D62] dark:focus-visible:outline-[#8fc0ea]"
						>
							<div role="img" aria-label={summary} className={cn("w-full flex-1", plotClassName)}>
								{children}
							</div>
						</Link>
					) : (
						<div
							role="img"
							aria-label={summary}
							className={cn("mt-4 w-full flex-1", plotClassName)}
						>
							{children}
						</div>
					)}
					{aux}
					<div className="sr-only">{table}</div>
				</>
			)}
		</figure>
	);
}

/** Hidden table for a single-series chart. */
export function SingleSeriesTable({
	points,
	labels,
	caption,
}: {
	points: ReadonlyArray<{ label: string; value: number | null }>;
	labels: ChartLabels;
	caption: string;
}) {
	return (
		<table>
			<caption>{caption}</caption>
			<thead>
				<tr>
					<th scope="col">{labels.period}</th>
					<th scope="col">{labels.value}</th>
				</tr>
			</thead>
			<tbody>
				{points.map((point) => (
					<tr key={point.label}>
						<th scope="row">{point.label}</th>
						<td>{point.value === null ? "—" : point.value}</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

/** Hidden table for a stacked/grouped multi-series chart. */
export function MultiSeriesTable({
	rows,
	series,
	labels,
	caption,
}: {
	rows: ReadonlyArray<Record<string, number | string | null | undefined>>;
	series: ReadonlyArray<{ key: string; label: string }>;
	labels: ChartLabels;
	caption: string;
}) {
	return (
		<table>
			<caption>{caption}</caption>
			<thead>
				<tr>
					<th scope="col">{labels.period}</th>
					{series.map((entry) => (
						<th key={entry.key} scope="col">
							{entry.label}
						</th>
					))}
				</tr>
			</thead>
			<tbody>
				{rows.map((row) => (
					<tr key={String(row.label)}>
						<th scope="row">{row.label}</th>
						{series.map((entry) => {
							const value = row[entry.key];
							return (
								<td key={entry.key}>
									{value === null || value === undefined ? "—" : Number(value)}
								</td>
							);
						})}
					</tr>
				))}
			</tbody>
		</table>
	);
}

/** Hidden table for a donut: one row per named segment. */
export function SegmentTable({
	segments,
	labels,
	caption,
}: {
	segments: ReadonlyArray<{ name: string; value: number }>;
	labels: ChartLabels;
	caption: string;
}) {
	return (
		<table>
			<caption>{caption}</caption>
			<thead>
				<tr>
					<th scope="col">{labels.name}</th>
					<th scope="col">{labels.value}</th>
				</tr>
			</thead>
			<tbody>
				{segments.map((segment) => (
					<tr key={segment.name}>
						<th scope="row">{segment.name}</th>
						<td>{segment.value}</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}
