import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

import path from "node:path";

const withNextIntl = createNextIntlPlugin("./i18n/request.ts");

// Shared directives for both the enforced and the Report-Only policy.
const cspDirectives = [
	"default-src 'self'",
	"style-src 'self' 'unsafe-inline'",
	// Profile pictures are served from the private `avatars` bucket through
	// short-lived Supabase signed URLs (#198, E20).
	"img-src 'self' data: blob: https://images.unsplash.com https://*.supabase.co",
	"font-src 'self'",
	"connect-src 'self' https://*.supabase.co wss://*.supabase.co",
	// F-025: forms and <base> tags may only target our origin — without
	// these, an injected <base> or form action could exfiltrate payloads.
	"form-action 'self'",
	"base-uri 'self'",
	// I-69: no plugin content exists in the app, so legacy <object>/<embed>
	// execution is blocked outright rather than inherited from default-src.
	"object-src 'none'",
	"frame-ancestors 'none'",
];

const devEval = process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";
const vercelScript = "https://va.vercel-scripts.com";

const securityHeaders = [
	{ key: "X-Content-Type-Options", value: "nosniff" },
	{ key: "X-Frame-Options", value: "DENY" },
	// HSTS: one year, subdomains included. No `preload` — that is a separate
	// owner decision and would be hard to undo.
	{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
	// "0" disables the legacy IE/Edge XSS auditor — "1; mode=block" can
	// itself be abused to mute parts of a page (F-013).
	{ key: "X-XSS-Protection", value: "0" },
	{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
	{ key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
	{
		key: "Content-Security-Policy",
		value: [
			// 'unsafe-inline' stays enforced for now: Next.js and our inline
			// hydration data depend on it.
			`script-src 'self' 'unsafe-inline' ${vercelScript}${devEval}`,
			...cspDirectives,
		].join("; "),
	},
	{
		// F-025: monitor the stricter policy (no 'unsafe-inline' scripts)
		// before enforcing it — violations report without breaking the app.
		key: "Content-Security-Policy-Report-Only",
		value: [`script-src 'self' ${vercelScript}${devEval}`, ...cspDirectives].join("; "),
	},
];

const nextConfig: NextConfig = {
	turbopack: {
		root: path.resolve(import.meta.dirname ?? process.cwd(), "../.."),
	},
	// `exceljs` is server-only XLSX parsing. Keep it and its `unzipper`
	// dependency external so Turbopack stops tracing into the package:
	// `unzipper@0.12.5`'s S3 backend does a top-level
	// `require('@aws-sdk/client-s3')` for a code path this app never calls
	// (uploads are parsed with the buffer reader), and the AWS SDK is not a
	// dependency. Externalising preserves the native runtime require.
	serverExternalPackages: ["@prisma/client", "exceljs", "unzipper"],
	experimental: {
		serverActions: {
			// Avatar uploads accept up to 2 MB; multipart framing needs headroom
			// above the framework's 1 MB default (#198).
			bodySizeLimit: "3mb",
		},
	},
	allowedDevOrigins: ["192.168.1.10"],
	devIndicators: false,
	// Don't ship the "X-Powered-By: Next.js" disclosure header (F-013).
	poweredByHeader: false,
	images: {
		remotePatterns: [
			{
				protocol: "https",
				hostname: "images.unsplash.com",
			},
		],
	},
	async headers() {
		return [
			{
				source: "/(.*)",
				headers: securityHeaders,
			},
		];
	},
	/**
	 * §3.1 retrofit: `/api/v1/*` is the canonical tree; the legacy `/api/*`
	 * paths are dual-served to the same handlers until LEGACY_API_SUNSET
	 * (2027-06-30). A rewrite, not a duplicate route file, so the two trees
	 * cannot drift. `beforeFiles` is required so the versioned path wins over
	 * the `/api/[...fallback]` 404 handler.
	 */
	async rewrites() {
		return {
			beforeFiles: [{ source: "/api/v1/:path*", destination: "/api/:path*" }],
			afterFiles: [],
			fallback: [],
		};
	},
};

export default withNextIntl(nextConfig);
