// Was sentry.client.config.ts. Next.js only picks up browser-side
// instrumentation from this filename under Turbopack, which Next 16 defaults
// to — the old name silently stops initialising Sentry in the browser there.
import * as Sentry from "@sentry/nextjs"
import { config as zodConfig } from "zod/v4/core"
import { beforeSend, IGNORED_ERRORS, SENTRY_DATA_COLLECTION } from "@/lib/sentry-scrub"

// The CSP on /login and /dashboard forbids eval, and zod's JIT probe
// (`new Function("")`, on the first object schema) files a violation report
// even though zod catches the throw (SCRUM-1534). This file runs before any
// page code in every client bundle; the config lives on globalThis, so every
// copy of zod reads it. The server keeps the JIT.
zodConfig({ jitless: true })

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  enabled: !!process.env.NEXT_PUBLIC_SENTRY_DSN,
  tracesSampleRate: 0.1,
  dataCollection: SENTRY_DATA_COLLECTION,
  ignoreErrors: IGNORED_ERRORS,
  beforeSend,
  replaysSessionSampleRate: 0,
  replaysOnErrorSampleRate: 1.0,
})

// Required for navigation instrumentation under the instrumentation-client
// convention; without it router transitions are not traced.
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart
