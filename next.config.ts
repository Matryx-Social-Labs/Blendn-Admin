import { withSentryConfig } from "@sentry/nextjs/config";
import type { NextConfig } from "next";
import { contentSecurityPolicy, sentryCspReportUri } from "./lib/csp-report";

// Where the CSP reports to. See lib/csp-report.ts and the policies below.
const cspReportUri = sentryCspReportUri(
  process.env.NEXT_PUBLIC_SENTRY_DSN,
  process.env.RAILWAY_ENVIRONMENT_NAME
);

/*
 * The CSP is enforced on the pages that hold the session cookie or load
 * Razorpay (SCRUM-1243; /invite reads the session to accept), and only
 * reported everywhere else -- Swagger UI at /api-docs needs 'unsafe-eval'.
 * Each path gets exactly one of the two headers: the report-only rule's
 * source excludes these by lookahead, so a path added to one list without
 * the other fails csp-report.test.ts.
 */
const CSP_ENFORCED_SOURCES = ["/dashboard/:path*", "/pay/:path*", "/login", "/invite"];
const CSP_REPORT_ONLY_SOURCE = "/:path((?!dashboard(?:/|$)|pay(?:/|$)|login$|invite$).*)";

// The e2e job's type-check skip must never reach a deployed build; the repo guard cannot see Railway's variables.
if (process.env.E2E_SKIP_NEXT_TYPECHECK && process.env.RAILWAY_ENVIRONMENT) {
  throw new Error("E2E_SKIP_NEXT_TYPECHECK is set on Railway: it is for the CI e2e job only (SCRUM-1594)")
}

const nextConfig: NextConfig = {
  // Disable x-powered-by header
  poweredByHeader: false,

  // Set on the CI e2e job's Build only: its type check repeated lint-and-types' and the build job's (67 s, 3.6 GB).
  // Types do not change what is emitted, so the e2e server is the same production build. Outside GitHub Actions it is
  // ignored, so a build anywhere else keeps the check (SCRUM-1594, e2e-typecheck-env.test.ts).
  typescript: { ignoreBuildErrors: process.env.E2E_SKIP_NEXT_TYPECHECK === "1" && process.env.GITHUB_ACTIONS === "true" },

  // Security headers
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            /*
             * HSTS. The dashboard holds a session cookie, so a single plaintext
             * request is a chance to steal it. Two years with preload is the
             * submission requirement.
             *
             * Ignored on plain HTTP, so it is inert in local development.
             */
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
        ],
      },
      /*
       * CSP. No XSS sink is known -- React escapes by default, the one
       * `dangerouslySetInnerHTML` builds CSS from a static config, and the
       * email templates escape every interpolation. CSP is what makes the
       * *next* one less catastrophic.
       *
       * Reports go to Sentry (SCRUM-321); no DSN, no reporting directive.
       * The directives live in lib/csp-report.ts so a test reads them.
       */
      {
        source: CSP_REPORT_ONLY_SOURCE,
        headers: [{ key: "Content-Security-Policy-Report-Only", value: contentSecurityPolicy(cspReportUri) }],
      },
      // 'unsafe-eval' only in development, for Next's overlay.
      ...CSP_ENFORCED_SOURCES.map((source) => ({
        source,
        headers: [
          {
            key: "Content-Security-Policy",
            value: contentSecurityPolicy(cspReportUri, process.env.NODE_ENV !== "production"),
          },
        ],
      })),
      /*
       * The pay page and its status door (SCRUM-1011). Its URL carries the
       * pay token, so no referrer leaves it (Razorpay's script is loaded from
       * here); it is never indexed and never cached. Listed after the
       * "/:path*" block, so its Referrer-Policy is the one sent.
       */
      {
        source: "/pay/:path*",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "Cache-Control", value: "no-store, max-age=0" },
        ],
      },
      // CORS for /api/mobile/* is handled per-request in middleware.ts
      // (origin allow-list). Do not add a static wildcard CORS block here -
      // it would apply to every request regardless of origin and override
      // the allow-list logic.
    ];
  },

  /*
   * Left to Node, not bundled. The bundler inlines `redis`, and its
   * `node:crypto` import fails inside the bundle ("Unsupported external type
   * Url for commonjs reference") — so on every boot with REDIS_URL set,
   * `lib/rate-limit-store.ts` logged "Redis unavailable, using in-process
   * counters" and every rate limit was per-process and reset on deploy. The
   * one log line said so, on staging, for as long as Redis has been configured.
   */
  /*
   * `expo-server-sdk` for the same reason, found on the v7 upgrade. Its
   * `undici` bundles to a dev-server chunk that throws on load ("'super'
   * keyword unexpected here"), so every route importing lib/push-notifications
   * answered 500 under `npm run dev` — announcements first. The production
   * build happened to survive it; Node resolving it is the same in both.
   */
  serverExternalPackages: ["redis", "@redis/client", "expo-server-sdk"],

  // Experimental features
  experimental: {
    // Enable server actions
    serverActions: {
      bodySizeLimit: "2mb",
    },
  },
};

// A production build without SENTRY_AUTH_TOKEN still succeeds, it just ships
// without source maps — which is only discovered later, when a production stack
// trace turns out to be unreadable. Say so at build time.
// NEXT_PHASE is set only during a real build; `next lint` also runs with
// NODE_ENV=production and would otherwise trip this warning.
if (
  process.env.NEXT_PHASE === "phase-production-build" &&
  !process.env.SENTRY_AUTH_TOKEN
) {
  console.warn(
    "[build] SENTRY_AUTH_TOKEN is not set — building without source map upload. " +
      "Production stack traces will stay minified."
  );
}

export default withSentryConfig(nextConfig, {
  // Only upload source maps when SENTRY_AUTH_TOKEN is available
  silent: !process.env.SENTRY_AUTH_TOKEN,
  // Replaces the deprecated `disableLogger: true`, which warned on every build.
  // Strips Sentry's debug logging from the production bundle.
  webpack: { treeshake: { removeDebugLogging: true } },
});
