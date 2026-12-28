import { logger } from "./logger"
import { z } from "zod"

/**
 * Environment variable validation schema
 * Validates required environment variables at startup
 */
const envSchema = z.object({
  // Database
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

  // NextAuth
  NEXTAUTH_URL: z.string().url("NEXTAUTH_URL must be a valid URL"),
  NEXTAUTH_SECRET: z.string().min(32, "NEXTAUTH_SECRET must be at least 32 characters"),

  // Mobile API
  MOBILE_JWT_SECRET: z.string().min(32, "MOBILE_JWT_SECRET must be at least 32 characters"),

  // Tigris object storage (optional — uploads are disabled without it).
  // These names must match what lib/tigris.ts actually reads; they were
  // previously documented as AWS_* here and in DEPLOYMENT.md, which meant a
  // deployment configured from the docs got uploads silently switched off.
  TIGRIS_ENDPOINT: z.string().optional(),
  TIGRIS_ACCESS_KEY: z.string().optional(),
  TIGRIS_SECRET_KEY: z.string().optional(),
  TIGRIS_BUCKET: z.string().default("blendn-media"),
  // Private documents (claim evidence). Defaults to `${TIGRIS_BUCKET}-private`;
  // created on boot if missing. See lib/tigris.ts.
  TIGRIS_PRIVATE_BUCKET: z.string().optional(),
  TIGRIS_REGION: z.string().default("auto"),

  // The media worker (services/media-worker): checks and copies event clips. Both or neither; unset = off.
  MEDIA_WORKER_URL: z.string().url().optional(),
  MEDIA_WORKER_SECRET: z.string().min(32, "MEDIA_WORKER_SECRET must be at least 32 characters").optional(),

  // OpenAI: the moderation model. Required on Railway production (`openaiKeyProblem`);
  // optional elsewhere.
  OPENAI_API_KEY: z.string().optional(),
  /** The mood classifier's chat model (lib/sentiment/classify.ts). Unset or blank: `DEFAULT_SENTIMENT_MODEL`. */
  SENTIMENT_MODEL: z.string().optional(),

  // Landing-page lead ingest. Optional because an environment that does not
  // serve organizers.blendn.app is a valid environment — but validated when
  // present, because a short shared secret is worse than an obvious absence.
  //
  // Comma-separated to make rotation two deploys instead of a flag day. The
  // length check applies to the whole list, which is deliberately loose: the
  // real guarantee is constant-time comparison in lib/leads.ts, not this.
  LANDING_INGEST_TOKEN: z
    .string()
    .min(32, "LANDING_INGEST_TOKEN must be at least 32 characters")
    .optional(),
  /// Where a new demo request is announced. Both optional and both free —
  /// set either, both, or neither. Nothing set means no notification and an
  /// info log, never a throw.
  LEADS_NOTIFY_EMAIL: z.string().email().optional(),
  /// A Slack (or Discord-compatible) incoming webhook. This is a bearer
  /// secret: anyone holding the URL can post to that channel.
  LEADS_SLACK_WEBHOOK_URL: z.string().url().optional(),
  /// Where staff hear about new reports and severe flags (`lib/staff-alert.ts`,
  /// every minute: counts and a link). Same two free channels as the lead alert, both optional:
  /// unset means a log line (an error in production), never a throw. The webhook
  /// URL is a bearer secret and is never logged.
  STAFF_ALERT_SLACK_WEBHOOK_URL: z.string().url().optional(),
  STAFF_ALERT_EMAIL: z.string().email().optional(),
  /// Where staff are paged (`pageStaff`, lib/staff-alert.ts): reports with an urgent reason (D-032, the
  /// `urgent` flag in lib/report-reasons.ts) as counts by reason and a link, and a pulled sexual image's page.
  /// A pager service's webhook or email-to-page address, either or both; neither set, pages go to the staff
  /// alert's channels. The webhook URL is a bearer secret and is never logged.
  STAFF_PAGE_WEBHOOK_URL: z.string().url().optional(),
  STAFF_PAGE_EMAIL: z.string().email().optional(),
  /// Where a reply to Blend'n mail goes (`reply_to`, lib/email.ts). Unset: no Reply-To, and a reply goes to
  /// `EMAIL_FROM`'s mailbox.
  EMAIL_REPLY_TO: z.string().email().optional(),
  /// The Resend webhook's signing secret (`whsec_…`, Svix). Unset: /api/webhooks/resend refuses everything, and
  /// bounces and complaints are not recorded (SCRUM-1280).
  RESEND_WEBHOOK_SECRET: z.string().optional(),

  // Two names for one deployment: the dashboard is served on one host and the
  // mobile API on the other. Both optional, and the rule only applies when
  // BOTH are set — half-configured is a mistake, not a policy, and enforcing
  // half of it would break one surface for no stated reason. Unset everywhere
  // means everything serves everywhere, which is right for local development.
  /**
   * Comma-separated ISO country codes the address search is restricted to, or
   * empty for no restriction. Defaults to India, which is where the product
   * launches.
   *
   * The restriction was hardcoded as `countrycodes=in` with nothing naming it,
   * and it fails in the least helpful way available: an organiser outside India
   * types their venue, gets **no results and no explanation**, and cannot fall
   * back to typing coordinates because the form derives those from the pin. A
   * product constraint no other file states, enforced silently by a query
   * parameter.
   *
   * Note the asymmetry it creates, which is now deliberate rather than
   * accidental: reverse geocoding (pin to address) has never been restricted,
   * so dropping a pin abroad resolves fine while searching for it does not.
   */
  GEOCODE_COUNTRY_CODES: z.string().default("in"),
  /** Nominatim's base URL for /api/geocode. Unset in production; CI's e2e points it at a stub (SCRUM-357). */
  GEOCODE_UPSTREAM: z.string().url().optional(),
  /** Overpass interpreter URL for /api/footprint. Unset in production (main + mirror); CI's e2e stubs it. */
  FOOTPRINT_UPSTREAM: z.string().url().optional(),
  /**
   * The oldest app build the mobile API still serves ("1.4.0"). A request whose
   * `X-App-Version` is a plain version below it is refused with a 426
   * `UPDATE_REQUIRED`; a missing, `unknown` or unparsable header never is.
   * Unset: no minimum. Read by `middleware.ts` (Edge) through lib/mobile-gate.ts.
   */
  MOBILE_MIN_APP_VERSION: z.string().optional(),
  MOBILE_MIN_APP_BUILD_IOS: z.string().optional(),
  MOBILE_MIN_APP_BUILD_ANDROID: z.string().optional(),
  /** `1` or `true`: every `/api/mobile` request is a 503 `MAINTENANCE`. Unset: off. `/api/health` and the dashboard are never affected. */
  MAINTENANCE_MODE: z.string().optional(),
  /** The `Retry-After` of that 503, in seconds (default 300, at most 3600). */
  MAINTENANCE_RETRY_AFTER_SECONDS: z.string().optional(),
  /**
   * Redis for the rate limiter and the match deck's exposure counts. Unset:
   * both count in this process's memory, correct at one replica. Set but down:
   * the same, at once; neither waits on Redis (SCRUM-1217).
   */
  REDIS_URL: z.string().optional(),
  /**
   * `1`: attach the Socket.io Redis adapter (lib/socket-server.ts), which a
   * second replica needs. Anything else: the in-memory adapter, which one
   * replica wants, because with the Redis one a Redis restart froze every room
   * emit. Never set on its own: see the comment there for the other two
   * preconditions of a second replica.
   */
  SOCKET_REDIS_ADAPTER: z.string().optional(),
  DASHBOARD_HOST: z.string().optional(),
  API_HOST: z.string().optional(),
  /**
   * Where Blendn+ is gated, and since when (`plusGateFor`). Unset or `false`:
   * launch season everywhere, everything unlocked. Otherwise comma-separated
   * entries `<city>:<YYYY-MM-DD>` — the day that city's gating went on, which
   * is what the 14-day trial for its existing people is measured from — or
   * `*:<date>` for everywhere. An entry without a date gates with no trial;
   * `true` is `*` with no date. Cities match through `canonicalCity`
   * (`Bangalore` is Bengaluru).
   */
  PLUS_GATING: z
    .string()
    .regex(
      /^\s*(true|false|((\*|[^:,]+)(:\d{4}-\d{2}-\d{2})?\s*)(,\s*(\*|[^:,]+)(:\d{4}-\d{2}-\d{2})?\s*)*)\s*$/i,
      "PLUS_GATING is `false`, `true`, or entries like `Bengaluru:2026-11-01,*:2027-01-01`"
    )
    .optional(),

  /**
   * Ticketing (SCRUM-1007): `true` turns on selling tickets and recording the
   * organizer ticketing terms (`ticketingOn`). Unset or anything else: off,
   * which is every environment until the owner says otherwise.
   */
  TICKETING: z.enum(["true", "false"]).optional(),

  /**
   * The key a ticket's QR is signed with (`ticketQrPayload`, lib/tickets.ts):
   * `<ticket id>.<HMAC-SHA256(this, ticket id)>`, derived on demand, stored
   * nowhere. 32 or more. Required once TICKETING is on (the refinement below);
   * rotating it invalidates every QR issued, never a door code.
   */
  TICKET_QR_KEY: z.string().min(32, "TICKET_QR_KEY must be at least 32 characters").optional(),
  /**
   * The key a pay link's token is signed with (lib/ticket-pay-token.ts): the
   * browser that opens the pay page has no JWT, so the link carries a 15-minute
   * HMAC bound to the order and its buyer. 32 or more, required once TICKETING
   * is on. Its own key, not the QR one: rotating it costs open pay links only.
   */
  TICKET_PAY_KEY: z.string().min(32, "TICKET_PAY_KEY must be at least 32 characters").optional(),
  /**
   * Where pay links point (`<PAY_BASE_URL>/pay/o/<orderId>?t=…`): https://pay.blendn.app
   * once its DNS exists (owner action), the service's own host before that.
   * Unset: NEXTAUTH_URL.
   */
  PAY_BASE_URL: z.string().url("PAY_BASE_URL must be an absolute URL").optional(),

  /**
   * RevenueCat (plan v2 §5). The value the RevenueCat dashboard sends as the
   * webhook's `Authorization` header is `Bearer <this>`. We choose it, so 32
   * or more. Unset: the webhook refuses everything and nothing grants Blendn+
   * from a store — the feature is off.
   */
  REVENUECAT_WEBHOOK_SECRET: z.string().min(32, "REVENUECAT_WEBHOOK_SECRET must be at least 32 characters").optional(),
  /**
   * RevenueCat's SECRET API key (`sk_…`, Project settings → API keys), for
   * the server's own reads and deletes: a TRANSFER is applied only as far as
   * RevenueCat's record of the receiving account confirms it, and an erased
   * account is deleted there too. Unset: transfers are recorded and applied
   * to nothing (fail closed). Never in the app.
   */
  REVENUECAT_SECRET_KEY: z.string().regex(/^sk_[A-Za-z0-9]+$/, "REVENUECAT_SECRET_KEY must look like sk_…").optional(),

  /**
   * Sign in with Apple token revocation on account deletion (App Store 5.1.1(v)).
   * A key with "Sign in with Apple" enabled (developer.apple.com → Keys): its
   * Team ID, Key ID and the `.p8` file's contents (newlines may be pasted as
   * `\n`). All three or nothing: unset, deletion still deletes and the skipped
   * revoke is logged and audited (`appleRevokeConfig`). `APPLE_BUNDLE_ID` is the
   * client id, defaulting to the app's bundle id; it is also the identity
   * token's audience (lib/mobile-auth.ts).
   */
  APPLE_TEAM_ID: z.string().regex(/^[A-Z0-9]{10}$/, "APPLE_TEAM_ID is the 10-character Team ID").optional(),
  APPLE_KEY_ID: z.string().regex(/^[A-Z0-9]{10}$/, "APPLE_KEY_ID is the 10-character Key ID").optional(),
  APPLE_PRIVATE_KEY: z.string().includes("BEGIN PRIVATE KEY", { message: "APPLE_PRIVATE_KEY is the .p8 file’s contents" }).optional(),
  APPLE_BUNDLE_ID: z.string().optional(),

  /**
   * App Review aid, OFF unless set (DEPLOYMENT.md § 7). Comma-separated USER IDS
   * (never emails: anybody can sign up with an address) of accounts that skip
   * the check-in geofence at events marked `review_demo`, and nothing else.
   * `seed:review` prints the id. Every bypass is logged and audited. Empty:
   * nothing changes.
   */
  REVIEW_ACCOUNT_IDS: z.string().optional(),

  /**
   * Razorpay (plan v2 §9.2). All optional: unset, the Plan page says payments
   * are off and the webhook refuses everything. A key id names its mode
   * (`rzp_test_…` / `rzp_live_…`), and the refinement below holds each mode to
   * its environment, so a live key cannot charge real money from staging and a
   * test key cannot hand out free Analytics in production.
   */
  RAZORPAY_KEY_ID: z.string().regex(/^rzp_(test|live)_[A-Za-z0-9]+$/, "RAZORPAY_KEY_ID must look like rzp_test_… or rzp_live_…").optional(),
  /** Razorpay generates this one (24 characters today), so the floor is theirs, not 32. */
  RAZORPAY_KEY_SECRET: z.string().min(16, "RAZORPAY_KEY_SECRET is shorter than any Razorpay key secret").optional(),
  /** We choose this one, in the Razorpay dashboard: a shared HMAC secret, so 32 or more. */
  RAZORPAY_WEBHOOK_SECRET: z.string().min(32, "RAZORPAY_WEBHOOK_SECRET must be at least 32 characters").optional(),
  /** Railway's name for the environment; "production" is the only one where a live key belongs. */
  RAILWAY_ENVIRONMENT_NAME: z.string().optional(),
  /** Staging only, for the seeds and the deploy step: staff members' own accounts, as addresses separated by commas. The server never reads it; `staffAccounts` (scripts/test-accounts.ts) does, and says what a missing or unreadable one means. */
  STAFF_ACCOUNT_EMAILS: z.string().optional(),
  /** Staging only: QA user ids whose messages and photos moderation judges `hide` (lib/moderation/staging-override.ts). Ignored unless RAILWAY_ENVIRONMENT_NAME is staging. */
  MODERATION_FORCE_HIDE_USER_IDS: z.string().optional(),

  /**
   * The secret the landing site's server sends as `x-share-proxy` on its calls
   * to `/api/public/share/*` (Flow 16). Holding it earns one thing: the
   * `x-share-client` address the landing forwards is believed, so a share page's
   * rate limit counts the visitor, not Vercel's egress. Unset or short: nobody
   * is believed and every caller is limited by its own address. 32 or more.
   *
   * UNSET is fine. SET but empty or shorter than 32 is not: `validateEnv` fails
   * on it, and `server.ts` runs that before binding in production, so the
   * container does not start. (`shareProxySecret()` below would treat a short
   * value as unset, but boot never gets that far.)
   */
  SHARE_PROXY_SECRET: z.string().min(32, "SHARE_PROXY_SECRET must be at least 32 characters").optional(),
  /** Bearer token for /api/health's pool, loop-delay and socket numbers (SCRUM-1221). Same rule as above: set means 32+. */
  HEALTH_METRICS_TOKEN: z.string().min(32, "HEALTH_METRICS_TOKEN must be at least 32 characters").optional(),

  /**
   * The dashboard's own Google OAuth web client: platform staff (`app_admin`) sign in with the company Google account
   * (SCRUM-1241). Not the mobile app's `GOOGLE_*_CLIENT_ID`, which is another audience. Both or neither: unset, the
   * provider is not registered and /login has no Google button (`dashboardGoogleClient`).
   */
  DASHBOARD_GOOGLE_CLIENT_ID: z.string().optional(),
  DASHBOARD_GOOGLE_CLIENT_SECRET: z.string().optional(),
  /**
   * `true`: an `app_admin` may not sign in to the dashboard with a password, and is sent no reset mail; they use
   * Google. Needs the client above, or boot refuses (it would lock every admin out). Unsetting it is the way back in
   * if Google sign-in is ever unavailable.
   */
  ADMIN_SSO_REQUIRED: z.enum(["true", "false"]).optional(),

  /** The public site links are built on (door QR, friend and crew links, mail). Unset = www. `publicSiteOrigin()` below. */
  PUBLIC_SITE_ORIGIN: z.string().optional(),

  // Application
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.string().default("3000"),
})

/**
 * Why this Razorpay key id does not belong in this environment, or null.
 *
 * Pure, so `lib/razorpay.ts` refuses the same thing at the moment of a call —
 * a script or a route that never ran `validateEnv` is still held to it.
 */
export function razorpayKeyModeProblem(
  keyId: string | undefined,
  environmentName: string | undefined
): string | null {
  if (!keyId) return null
  const production = environmentName === "production"
  if (production && !keyId.startsWith("rzp_live_")) {
    return "RAZORPAY_KEY_ID is a test key in production: payments would grant Analytics for test money"
  }
  if (!production && !keyId.startsWith("rzp_test_")) {
    return `RAZORPAY_KEY_ID is a live key outside production (${environmentName ?? "no Railway environment"}): it would charge real money`
  }
  return null
}

/**
 * Why this environment may not run without OPENAI_API_KEY, or null.
 *
 * Production runs the model checks, so it refuses to boot without the key. Gated on the
 * Railway name, not NODE_ENV: CI's e2e lane boots NODE_ENV=production with no
 * key and must keep booting.
 */
export function openaiKeyProblem(
  key: string | undefined,
  environmentName: string | undefined
): string | null {
  if (environmentName !== "production" || key?.trim()) return null
  return "OPENAI_API_KEY is required in production: set it on the Railway production service"
}

const DEFAULT_SITE_ORIGIN = "https://www.blendn.app"

/**
 * Why this `PUBLIC_SITE_ORIGIN` must not be used here, or null. Pure, so the
 * helper refuses at the moment of a call what boot refuses (as Razorpay does).
 *
 * An https origin exactly as `URL` writes it: no path, no slash, no query, no
 * credentials. Production holds www only: a QR printed from production must
 * never point at staging.
 */
export function publicSiteOriginProblem(value: string | undefined, environmentName: string | undefined): string | null {
  if (!value) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return "PUBLIC_SITE_ORIGIN is not a URL"
  }
  if (url.protocol !== "https:" || url.origin !== value) {
    return "PUBLIC_SITE_ORIGIN must be a bare https origin, like https://staging.blendn.app (no path, no trailing slash)"
  }
  if (environmentName === "production" && value !== DEFAULT_SITE_ORIGIN) {
    return `PUBLIC_SITE_ORIGIN in production must be ${DEFAULT_SITE_ORIGIN} or unset`
  }
  return null
}

/**
 * The origin of every link the server mints to the public site, no trailing
 * slash. Server config only, never a request header: these links are printed
 * on door QR codes and sent in mails. Throws on a value boot would refuse.
 */
export function publicSiteOrigin(): string {
  const value = process.env.PUBLIC_SITE_ORIGIN?.trim() || undefined
  const problem = publicSiteOriginProblem(value, process.env.RAILWAY_ENVIRONMENT_NAME)
  if (problem) throw new Error(problem)
  return value ?? DEFAULT_SITE_ORIGIN
}

const refinedEnvSchema = envSchema.superRefine((env, ctx) => {
  const openai = openaiKeyProblem(env.OPENAI_API_KEY, env.RAILWAY_ENVIRONMENT_NAME)
  if (openai) ctx.addIssue({ code: "custom", path: ["OPENAI_API_KEY"], message: openai })
  const site = publicSiteOriginProblem(env.PUBLIC_SITE_ORIGIN?.trim() || undefined, env.RAILWAY_ENVIRONMENT_NAME)
  if (site) ctx.addIssue({ code: "custom", path: ["PUBLIC_SITE_ORIGIN"], message: site })
  // Selling with no QR key issues tickets that cannot be checked at the door.
  if (env.TICKETING === "true" && !env.TICKET_QR_KEY) {
    ctx.addIssue({ code: "custom", path: ["TICKET_QR_KEY"], message: "TICKET_QR_KEY is required once TICKETING is on" })
  }
  // Selling with no pay key creates orders nobody can open the pay page for.
  if (env.TICKETING === "true" && !env.TICKET_PAY_KEY) {
    ctx.addIssue({ code: "custom", path: ["TICKET_PAY_KEY"], message: "TICKET_PAY_KEY is required once TICKETING is on" })
  }
  // Half a client is a mistake, not a policy; the flag without one refuses every admin a way in.
  const google = [env.DASHBOARD_GOOGLE_CLIENT_ID, env.DASHBOARD_GOOGLE_CLIENT_SECRET].filter((v) => v?.trim()).length
  if (google === 1) {
    ctx.addIssue({ code: "custom", path: ["DASHBOARD_GOOGLE_CLIENT_SECRET"], message: "set DASHBOARD_GOOGLE_CLIENT_ID and DASHBOARD_GOOGLE_CLIENT_SECRET together, or neither" })
  }
  if (env.ADMIN_SSO_REQUIRED === "true" && google !== 2) {
    ctx.addIssue({ code: "custom", path: ["ADMIN_SSO_REQUIRED"], message: "ADMIN_SSO_REQUIRED=true needs DASHBOARD_GOOGLE_CLIENT_ID and DASHBOARD_GOOGLE_CLIENT_SECRET: admins would have no way in" })
  }
  const mode = razorpayKeyModeProblem(env.RAZORPAY_KEY_ID, env.RAILWAY_ENVIRONMENT_NAME)
  if (mode) ctx.addIssue({ code: "custom", path: ["RAZORPAY_KEY_ID"], message: mode })
  // Half a key pair is a mistake, not a policy: checkout would fail on the
  // first click with nothing at boot to say why.
  if (Boolean(env.RAZORPAY_KEY_ID) !== Boolean(env.RAZORPAY_KEY_SECRET)) {
    ctx.addIssue({
      code: "custom",
      path: ["RAZORPAY_KEY_SECRET"],
      message: "set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET together, or neither",
    })
  }
  // Keys without the webhook secret take money and grant nothing: the
  // entitlement is written only by the signed webhook.
  if (env.RAZORPAY_KEY_ID && !env.RAZORPAY_WEBHOOK_SECRET) {
    ctx.addIssue({
      code: "custom",
      path: ["RAZORPAY_WEBHOOK_SECRET"],
      message: "RAZORPAY_WEBHOOK_SECRET is required once RAZORPAY_KEY_ID is set: without it a payment is taken and never granted",
    })
  }
})

export interface RazorpayKeys {
  keyId: string
  keySecret: string
}

/**
 * The Razorpay API keys, or null when payments are off here. Off includes
 * "keys set, webhook secret missing", for the reason above. Throws on a key in
 * the wrong mode, so a script or route that never ran `validateEnv` is still
 * held to it. The one reader of these variables (with the secret below).
 */
export function razorpayKeys(): RazorpayKeys | null {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim()
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim()
  if (!keyId || !keySecret || !razorpayWebhookSecret()) return null
  const problem = razorpayKeyModeProblem(keyId, process.env.RAILWAY_ENVIRONMENT_NAME)
  if (problem) throw new Error(problem)
  return { keyId, keySecret }
}

/** The webhook's shared secret, or null when the webhook is off (unset or too short to be ours). */
export function razorpayWebhookSecret(): string | null {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim()
  return secret && secret.length >= 32 ? secret : null
}

/** The dashboard's Google client, or null when staff Google sign-in is off here (unset, or only half set). */
export function dashboardGoogleClient(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.DASHBOARD_GOOGLE_CLIENT_ID?.trim()
  const clientSecret = process.env.DASHBOARD_GOOGLE_CLIENT_SECRET?.trim()
  return clientId && clientSecret ? { clientId, clientSecret } : null
}

/** Whether an `app_admin` must sign in with Google: no dashboard password, no reset mail. */
export const adminSsoRequired = (): boolean => process.env.ADMIN_SSO_REQUIRED === "true"

export type Env = z.infer<typeof envSchema>

/**
 * Validate environment variables
 * Call this at application startup
 */
export function validateEnv(): Env {
  const parsed = refinedEnvSchema.safeParse(process.env)

  if (!parsed.success) {
    logger.error("Invalid environment variables", {
      fieldErrors: parsed.error.flatten().fieldErrors,
    })
    throw new Error("Invalid environment variables")
  }

  return parsed.data
}

/**
 * Why Google sign-in is about to fail, or null if the config is coherent.
 *
 * This exists because it already happened. Production ran with only
 * `GOOGLE_IOS_CLIENT_ID` set, and `@react-native-google-signin/google-signin`
 * asks Google to audience the id token to the **web** ("server") client id --
 * so `verifyGoogleIdToken` rejected every real sign-in on `aud`, and the only
 * trace was a `Google token audience mismatch` warning that reads like an
 * attacker rather than like our own misconfiguration.
 *
 * Nothing failed loudly: the health check was green, the server booted, and
 * email sign-in worked. A config that breaks one auth path and nothing else is
 * exactly the config that survives unnoticed, so it has to announce itself at
 * boot.
 *
 * Deliberately a warning and not a throw. An environment that offers only
 * email sign-in is legitimate, and refusing to boot over it would turn a
 * degraded login into an outage.
 */
export function googleSignInConfigWarning(
  // The three values, not `process.env`. This repo's `ProcessEnv` is a closed
  // type with no index signature, so neither a default nor a whole-env
  // parameter typechecks without a cast — and a cast here would defeat the
  // point of a function whose whole job is catching a config mistake.
  env: {
    GOOGLE_WEB_CLIENT_ID?: string
    GOOGLE_IOS_CLIENT_ID?: string
    GOOGLE_ANDROID_CLIENT_ID?: string
  }
): string | null {
  const web = env.GOOGLE_WEB_CLIENT_ID
  const native = env.GOOGLE_IOS_CLIENT_ID || env.GOOGLE_ANDROID_CLIENT_ID

  if (!web && !native) {
    return "no GOOGLE_*_CLIENT_ID set — every Google sign-in will be rejected (email sign-in is unaffected)"
  }
  if (!web) {
    return "GOOGLE_WEB_CLIENT_ID unset while a native client id is set — the mobile SDK audiences its id token to the *web* client, so every Google sign-in will fail on `aud`"
  }
  return null
}

/**
 * One name per city for the Plus launch-season list, whatever spelling a venue
 * or event was saved with. Browsing has its own, as data: `cities.match_names`.
 */
const CITY_ALIASES: Record<string, string> = {
  bangalore: "bengaluru",
  "bengaluru urban": "bengaluru",
  bombay: "mumbai",
  "new delhi": "delhi",
  gurgaon: "gurugram",
  calcutta: "kolkata",
  madras: "chennai",
  poona: "pune",
  mysore: "mysuru",
}

export function canonicalCity(city: string | null | undefined): string | null {
  const key = city?.trim().toLowerCase().replace(/\s+/g, " ")
  return key ? (CITY_ALIASES[key] ?? key) : null
}

export interface PlusGate {
  gated: boolean
  /** The day gating went on here: the trial is for people who were already out before it. Null: no trial. */
  flippedAt: Date | null
}

/** `PLUS_GATING` read as city → flip date (or null). `*` is everywhere. */
function gatingEntries(): Map<string, Date | null> {
  const raw = process.env.PLUS_GATING?.trim()
  const out = new Map<string, Date | null>()
  if (!raw || raw.toLowerCase() === "false") return out
  if (raw.toLowerCase() === "true") return out.set("*", null)
  for (const entry of raw.split(",")) {
    const [name, day] = entry.split(":").map((p) => p.trim())
    const at = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? new Date(`${day}T00:00:00+05:30`) : null
    const key = name === "*" ? "*" : canonicalCity(name)
    if (key) out.set(key, at && !Number.isNaN(at.getTime()) ? at : null)
  }
  return out
}

const reportedUngated = new Set<string>()

/**
 * Is Blendn+ gated where this is (`PLUS_GATING`), and since when? A city not
 * named is in its launch season: every Plus feature is everyone's (plan v2
 * §9.3). A place with no city, while anything is gated, is gated — a missing
 * city must not be a way round the gate — and takes `*`'s date, else the
 * earliest named. A city that matches nothing is logged once, so a spelling
 * the alias map lacks is seen rather than silently free.
 */
export function plusGateFor(city: string | null | undefined): PlusGate {
  const entries = gatingEntries()
  if (entries.size === 0) return { gated: false, flippedAt: null }
  const key = canonicalCity(city)
  if (entries.has("*")) return { gated: true, flippedAt: (key && entries.get(key)) || entries.get("*") || null }
  if (key === null) {
    const days = [...entries.values()].filter((d): d is Date => d !== null)
    return { gated: true, flippedAt: days.length ? new Date(Math.min(...days.map((d) => d.getTime()))) : null }
  }
  if (entries.has(key)) return { gated: true, flippedAt: entries.get(key) ?? null }
  if (!reportedUngated.has(key)) {
    reportedUngated.add(key)
    logger.info("Blendn+ is not gated in this city (launch season)", { city: key })
  }
  return { gated: false, flippedAt: null }
}

/** Is Blendn+ gated everywhere (`*`, or `true`)? */
export function plusGatedEverywhere(): boolean {
  return gatingEntries().has("*")
}

/** Is Blendn+ gated anywhere at all? False in a launch season everywhere, so a gate can skip its queries. */
export function plusGatedAnywhere(): boolean {
  return gatingEntries().size > 0
}

/** The share proxy's shared secret, or null when no caller is trusted to name its client (unset or too short to be ours). */
export function shareProxySecret(): string | null {
  const secret = process.env.SHARE_PROXY_SECRET?.trim()
  return secret && secret.length >= 32 ? secret : null
}

/** Who may read the process gauges on /api/health (SCRUM-1221), or null when unset or too short to be ours. */
export function healthMetricsToken(): string | null {
  const token = process.env.HEALTH_METRICS_TOKEN?.trim()
  return token && token.length >= 32 ? token : null
}

/** RevenueCat's secret API key, or null when the server's own RevenueCat calls are off. */
export function revenuecatSecretKey(): string | null {
  const key = process.env.REVENUECAT_SECRET_KEY?.trim()
  return key && /^sk_[A-Za-z0-9]+$/.test(key) ? key : null
}

/** The RevenueCat webhook's shared secret, or null when the webhook is off (unset or too short to be ours). */
export function revenuecatWebhookSecret(): string | null {
  const secret = process.env.REVENUECAT_WEBHOOK_SECRET?.trim()
  return secret && secret.length >= 32 ? secret : null
}

/**
 * The mood classifier's default model: OpenAI's current small chat model, per
 * https://developers.openai.com/api/docs/deprecations (read 2026-11-26, SCRUM-1226). It was a hard-coded
 * gpt-4o-mini, which OpenAI shuts down on 2027-01-14. When OpenAI retires this one, set `SENTIMENT_MODEL`.
 */
const DEFAULT_SENTIMENT_MODEL = "gpt-6-luna"

/** The mood classifier's model: `SENTIMENT_MODEL`, or the default when unset or blank. */
export function sentimentModel(): string {
  return process.env.SENTIMENT_MODEL?.trim() || DEFAULT_SENTIMENT_MODEL
}

/** Where replies to Blend'n mail go, or null for no Reply-To. */
export function emailReplyTo(): string | null {
  return process.env.EMAIL_REPLY_TO?.trim() || null
}

/**
 * The Resend webhook's signing key: the bytes after `whsec_`, base64-decoded (Svix), or null when the webhook is off
 * (unset, not a `whsec_` secret, or under 24 bytes, which no Svix secret is).
 */
export function resendWebhookKey(): Buffer | null {
  const secret = process.env.RESEND_WEBHOOK_SECRET?.trim()
  if (!secret?.startsWith("whsec_")) return null
  const key = Buffer.from(secret.slice("whsec_".length), "base64")
  return key.length >= 24 ? key : null
}

/** The Sign in with Apple client id: the app's bundle id. Also the identity token's audience. */
export function appleClientId(): string {
  return process.env.APPLE_BUNDLE_ID?.trim() || "com.matryxsociallabs.blendn"
}

export interface AppleRevokeConfig {
  teamId: string
  keyId: string
  privateKey: string
  clientId: string
}

/** What revoking a Sign in with Apple grant needs, or null when any of it is missing (the revoke is then skipped). */
export function appleRevokeConfig(): AppleRevokeConfig | null {
  const teamId = process.env.APPLE_TEAM_ID?.trim()
  const keyId = process.env.APPLE_KEY_ID?.trim()
  // Railway and .env files often carry a pasted .p8 as one line with literal `\n`.
  const privateKey = process.env.APPLE_PRIVATE_KEY?.replace(/\\n/g, "\n").trim()
  if (!teamId || !keyId || !privateKey) return null
  return { teamId, keyId, privateKey, clientId: appleClientId() }
}

/** `REVIEW_ACCOUNT_IDS`: the user ids of the App Review accounts. Empty (the default): the aid is off. */
export function reviewAccountIds(): Set<string> {
  const raw = process.env.REVIEW_ACCOUNT_IDS ?? ""
  return new Set(raw.split(",").map((id) => id.trim()).filter(Boolean))
}

/**
 * The store environment whose purchases grant Blendn+ here: real money in
 * production, sandbox everywhere else. The other one is recorded and never
 * granted, so a sandbox purchase cannot hand out Plus in production and a real
 * one cannot on staging (test plan MN-U05). Same rule as the Razorpay key mode.
 */
export function storeEnvironment(): "PRODUCTION" | "SANDBOX" {
  return process.env.RAILWAY_ENVIRONMENT_NAME === "production" ? "PRODUCTION" : "SANDBOX"
}

/**
 * The dashboard's own host when the host split is on (`DASHBOARD_HOST`, bare:
 * no scheme), else null. `middleware.ts` reads the variable itself because it
 * runs on the Edge; everything else reads it here.
 */
export function dashboardHost(): string | null {
  // Bare by contract; a scheme or a trailing slash pasted in is forgiven here,
  // so a link built from it is never "https://https://…" (step 5 review).
  const host = process.env.DASHBOARD_HOST?.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "")
  return host ? host : null
}

/** Whether ticketing is on here (`TICKETING=true`). Off by default; the one reader of the variable. */
export function ticketingOn(): boolean {
  return process.env.TICKETING?.trim() === "true"
}

/**
 * The ticket QR signing key. Throws when unset or shorter than 32: a ticket
 * whose QR cannot be signed or checked is a bug to surface, not a fallback to
 * take. The one reader of the variable.
 */
export function ticketQrKey(): string {
  const key = process.env.TICKET_QR_KEY?.trim()
  if (!key || key.length < 32) throw new Error("TICKET_QR_KEY is not set (32+ characters): required while TICKETING is on")
  return key
}

/** The pay link signing key (lib/ticket-pay-token.ts). Throws when unset or short, as `ticketQrKey` does. */
export function ticketPayKey(): string {
  const key = process.env.TICKET_PAY_KEY?.trim()
  if (!key || key.length < 32) throw new Error("TICKET_PAY_KEY is not set (32+ characters): required while TICKETING is on")
  return key
}

/** The origin pay links are built on: `PAY_BASE_URL`, else `NEXTAUTH_URL`, without a trailing slash. */
export function payBaseUrl(): string {
  const base = (process.env.PAY_BASE_URL?.trim() || process.env.NEXTAUTH_URL?.trim() || "").replace(/\/+$/, "")
  if (!base) throw new Error("PAY_BASE_URL (or NEXTAUTH_URL) is not set: pay links need a host")
  return base
}

/**
 * Whether the app's store listings are public yet (`APP_STORE_LISTED`,
 * `PLAY_LISTED`; the landing page's own names). A store link before its listing
 * is public is a dead end, so nothing offers one until the flag says `true`.
 */
export function storeListings(): { appStore: boolean; play: boolean } {
  return {
    appStore: process.env.APP_STORE_LISTED?.trim() === "true",
    play: process.env.PLAY_LISTED?.trim() === "true",
  }
}
