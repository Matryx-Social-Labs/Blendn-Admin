// ── Rate Limiting ──────────────────────────────────────
export const RATE_LIMIT_MAX_ENTRIES = 10_000

export const RATE_LIMIT_WINDOW = {
  SIGNIN: 15 * 60 * 1000, // 15 minutes
  SIGNIN_MINUTE: 60 * 1000, // 1 minute
  SIGNUP: 10 * 60 * 1000, // 10 minutes
  GOOGLE_AUTH: 10 * 60 * 1000, // 10 minutes
  REFRESH: 15 * 60 * 1000, // 15 minutes
  BATCH: 60 * 1000, // 1 minute
  CHECKINS_BATCH: 60 * 1000, // 1 minute
  DASHBOARD_SIGNIN: 15 * 60 * 1000, // 15 minutes
  DASHBOARD_SIGNIN_ACCOUNT_DAY: 24 * 60 * 60 * 1000, // 24 hours
  ORGANISER_BROADCAST: 60 * 1000, // 1 minute
  PRIVATE_MESSAGE: 60 * 1000, // 1 minute
  SHARE_PUBLIC: 60 * 1000, // 1 minute
} as const

export const RATE_LIMIT_MAX_REQUESTS = {
  // Per client network, every try (D-180).
  SIGNIN: 300,
  // At most 30 password tries a minute from one address (D-180a); Google and Apple do not count here.
  // The load run's sign-in scenario (V4) measures it.
  SIGNIN_MINUTE: 30,
  // Per account on one network, wrong passwords only (D-134).
  SIGNIN_ACCOUNT: 5,
  // Per client network (D-097).
  SIGNUP: 20,
  // Google and Apple, each, per client network (D-180).
  // A venue whose whole crowd shares one Wi-Fi is read again with the load run (V4, V6).
  GOOGLE_AUTH: 100,
  // Per client network, a ceiling for scripts: every signed-in phone refreshes about once a window, and a venue's
  // Wi-Fi or a mobile carrier puts thousands of them behind one address (SCRUM-1672).
  REFRESH: 10_000,
  // Per account on one network.
  REFRESH_ACCOUNT: 20,
  BATCH: 30,
  // Per client network, beside the per-person `read` policy.
  CHECKINS_BATCH: 3_000,
  DASHBOARD_SIGNIN: 5,
  // Wrong passwords per EMAIL, from any network (audit 2026-10-24, WEB M5): the ceiling on spraying
  // from many addresses. Two windows, 15 minutes and 24 hours. Anyone can spend it against a name, so
  // a completed password reset (proof of the mailbox) clears it. Each network is held to
  // DASHBOARD_SIGNIN above first, so reaching 20 takes four networks.
  DASHBOARD_SIGNIN_ACCOUNT: 20,
  DASHBOARD_SIGNIN_ACCOUNT_DAY: 200,
  // Announcements and sponsored messages broadcast to every attendee.
  ORGANISER_BROADCAST: 10,
  PRIVATE_MESSAGE: 30,
  // Per client network, on the public share read the landing pages call (Flow 16).
  SHARE_PUBLIC: 120,
} as const

// ── Caching ───────────────────────────────────────────
export const EVENTS_CACHE_TTL_MS = 30 * 1000 // 30 seconds
export const EVENTS_CACHE_MAX_SIZE = 100

// ── Pagination ────────────────────────────────────────
export const PAGINATION = {
  DEFAULT_PAGE: 1,
  DEFAULT_LIMIT: 20,
  MAX_LIMIT: 100,
  DEFAULT_CHAT_LIMIT: 50,
} as const

/**
 * How many venue records the admin index fetches at once.
 *
 * It fetched every venue in the database and rendered every row with no search
 * and no pagination — 395 rows and a 15,812px document on the local seed alone,
 * with two correlated counts per row.
 *
 * Here rather than beside the query, because that query lives in a
 * `"use server"` module, which may only export async functions. An
 * `export const` there is a build error invisible to `tsc` and to the whole
 * unit suite; only `next build` sees it. This is the second time.
 */
export const VENUE_INDEX_PAGE = 200

/**
 * How many structured interests one person may hold.
 *
 * An abuse ceiling, not a UI preference. Ranking sums IDF weights over shared
 * interests, and IDF damps *a category many people hold* — it does nothing
 * about *one person holding many categories*. Without a cap, ticking all 67
 * leaves shares an interest with everybody at full rarity weight and puts you
 * top of every list in the room; the damping only arrives once enough people
 * copy you, so the first one to try it is rewarded.
 *
 * The app shows the same number (`components/InterestPicker.tsx`), which until
 * now was the only thing enforcing it.
 */
export const MAX_INTERESTS = 10

/**
 * The check-in radius a new event's form starts at, in metres.
 *
 * Three files hardcoded `100` — the create form's default, the editor's
 * rehydrate fallback, and the location section's display fallback — while
 * `events.check_in_radius` carries a database default of **30**. Two numbers
 * for one field, and the register counted them as three conflicting defaults.
 *
 * The client trio is what an organiser actually meets, so it is consolidated
 * here rather than aligned downward: the register's own conclusion about
 * curated pins applies to every event, in that *too tight is the more
 * expensive error* — a fence that refuses somebody standing in the right place
 * costs more than one that admits the pavement.
 *
 * **The column default is deliberately left at 30 rather than migrated.** It is
 * reachable only by a caller that omits the field entirely, since both write
 * paths spread it conditionally and the form always sends a value; changing a
 * production column default to fix a value nearly nothing reads would be a
 * migration bought for a comment. This is that comment.
 *
 * Mostly vestigial either way: `geofence` supersedes this column, and where a
 * fence exists the form derives the radius from it (`extent + buffer`) rather
 * than using any default at all.
 */
export const DEFAULT_CHECK_IN_RADIUS_M = 100

// ── Sponsorship ───────────────────────────────────────────
/**
 * The policy numbers for sponsored placement.
 *
 * Grouped here rather than written into the sentence that needs them, matching
 * how every other tunable in this file is handled. `MIN_REPORTABLE` in
 * particular is a privacy control with two readers — the poll results and the
 * sponsor report — and they must never disagree.
 */
export const SPONSORSHIP = {
  /**
   * Below this, a per-option breakdown or a sponsor-facing figure identifies
   * people rather than describing them.
   *
   * Small rooms are normal: check-in never refuses, so capacity is a signal
   * and not a door. In a room of six, "1 vote · Leaving early" names that
   * person to everyone still there.
   *
   * Suppression is not per-cell. Hiding one option while publishing the total
   * leaks it by subtraction, and hiding all but one leaves the survivor
   * recoverable — see `lib/disclosure.ts` for the full rule.
   */
  MIN_REPORTABLE: 5,
  /** A room people joined to talk to strangers is not an ad break. */
  MAX_PLACEMENTS_PER_EVENT: 3,
  /**
   * Across ALL sponsors combined, not per campaign. Three advertisers each
   * individually well-behaved at 30 minutes still fire something every ten, and
   * the attendee does not care that each one behaved.
   */
  ROOM_MIN_GAP_MINUTES: 20,
  /** The floor a single campaign may be set to. */
  MIN_INTERVAL_MINUTES: 20,
  MAX_IMAGE_BYTES: 5 * 1024 * 1024,
  MAX_VIDEO_BYTES: 100 * 1024 * 1024,
  /** Consecutive send failures before a campaign deactivates itself. */
  FAILURE_LIMIT: 3,
} as const

/**
 * The pre-event board.
 *
 * The two caps below bound different abuses and are deliberately different
 * numbers: the first bounds a spray, the second bounds persistence. Somebody
 * can be under the first all evening by waiting for answers, and the second is
 * what stops them working through the whole board a week at a time.
 *
 * Here rather than inline because they are product decisions somebody will
 * want to argue with, and a number buried in a route is a number nobody
 * revisits.
 */
/** Message requests: the caps on the one channel a stranger never opted into (SCRUM-1050). */
export const MESSAGE_REQUEST = {
  /** An account younger than this is new, and gets `newAccountRequestDay` (3 a day). */
  NEW_ACCOUNT_MS: 24 * 60 * 60 * 1000,
  /**
   * Unanswered requests one person may have out at once. "Unanswered" is as the
   * sender sees it: a decline and a block are never told, so they hold a slot
   * as a pending request does; only an accept, or age, frees one.
   */
  MAX_UNANSWERED: 10,
  /** How long an unanswered request holds its slot. A week unanswered is ignored. */
  UNANSWERED_WINDOW_MS: 7 * 24 * 60 * 60 * 1000,
} as const

export const BOARD = {
  /**
   * Unanswered requests one person may have out at once.
   *
   * Five is enough to ask everybody plausibly worth asking at one event and
   * few enough that a spray is obvious. It clears as people answer, so an
   * active user is never blocked by their own patience.
   */
  MAX_OUTSTANDING_REQUESTS: 5,
  /**
   * Requests sent per rolling week, across every board.
   *
   * The outstanding cap alone is defeatable by persistence: withdraw, re-send,
   * withdraw, re-send. This bounds the total regardless of how quickly they
   * are answered.
   */
  MAX_REQUESTS_PER_WEEK: 20,
  /** The window the weekly cap counts over. */
  REQUEST_WEEK_DAYS: 7,
  /** Longest a post may be. Long enough for a plan, short enough to scan. */
  MAX_POST_LENGTH: 500,
  /** Longest an ask may be. "Can I join?" needs no essay. */
  MAX_REQUEST_LENGTH: 300,
  /** Longest the host's pinned Lobby note may be (CHECK `board_host_posts_body_length`, char_length 1–500). */
  MAX_HOST_POST_LENGTH: 500,
} as const

/**
 * Crews (plan v2 §6, §8.3). Product decisions, so they live here where they
 * can be argued with, not in a route.
 */
export const CREW = {
  /**
   * Room for a bigger group — a run club, a whole office floor (owner
   * 2026-11-14: "let them have like 25 at least"; it was 12). Members plus open
   * invites, counted under a lock on the crew row, so two accepts at once cannot
   * both take the last seat (lib/crews/crews.ts). Size never limits crew ↔ crew:
   * two full crews Mix into one room of up to 50. Crew ↔ person is
   * `MAX_SOLO_MATCH`, which this does not move.
   */
  MAX_MEMBERS: 25,
  /** Below this a crew dissolves (D-15): one person is not a crew. */
  MIN_MEMBERS: 2,
  /**
   * Crews larger than this match crews only, never one person: one stranger
   * facing a big group is a bad night and a safety concern (§8.3).
   */
  MAX_SOLO_MATCH: 6,
  NAME_MIN: 2,
  NAME_MAX: 32,
  BIO_MAX: 140,
  /**
   * A crew's own hashtags (owner 2026-11-14, pick A): up to 5 — a card line
   * holds about three, a page wraps five, more reads as spam — each up to 24
   * characters after the #, an emoji one (`crews_tags_max` holds the count in SQL).
   */
  MAX_TAGS: 5,
  TAG_MAX: 24,
  /** Crew cards per page at an event (`GET /events/:id/crews`), and the most one page may ask for. */
  CARDS_DEFAULT: 30,
  CARDS_MAX: 50,
  /*
   * Caps (C10), so a crew cannot be a way to push strangers' phones: an
   * invite is a push, and a crew is a way to send ten of them.
   */
  /** Standing crews one person may own at once. */
  MAX_OWNED: 3,
  /** Standing crews one person may be in at once, owned ones included. */
  MAX_JOINED: 10,
  /** Crews one person may create in `CREATE_WINDOW_MS`. */
  MAX_CREATED_PER_WINDOW: 3,
  CREATE_WINDOW_MS: 24 * 60 * 60 * 1000,
  /** One invite push per inviter and invitee in this window, whatever the crew. */
  INVITE_PUSH_WINDOW_MS: 24 * 60 * 60 * 1000,
  /** An invite nobody answered lapses: it stops showing and can be sent again. */
  INVITE_TTL_MS: 14 * 24 * 60 * 60 * 1000,
  /** "Going together": nights one crew may mark in `PLANS_WINDOW_MS` (NOTES S4) — each is a push to the crew. */
  MAX_PLANS_PER_WINDOW: 3,
  PLANS_WINDOW_MS: 24 * 60 * 60 * 1000,
  /**
   * A declined invite is not re-sent — nor its push — for this long; after it,
   * asking again is a new ask.
   */
  REINVITE_AFTER_DECLINE_MS: 30 * 24 * 60 * 60 * 1000,
  /** A crew invite link (S7) works once, for this long (decided per advisor, 2026-11-21). */
  LINK_TTL_MS: 7 * 24 * 60 * 60 * 1000,
  /** Links one member may make in `CREATE_WINDOW_MS`, every crew: each is a way in for a stranger. */
  LINKS_PER_WINDOW: 10,
} as const

/**
 * Event media (docs/MEDIA.md). The dashboard measures each upload in the
 * browser and the write route checks it against these (SCRUM-1066).
 */
export const MEDIA = {
  /** A clip plays at most this long; the Featured lap is timed to it. */
  MAX_CLIP_MS: 15_000,
  /** A "15 second" export often measures 15.02 to 15.2 s (audio padding), so refuse only past this much over (decided per advisor). */
  CLIP_TOLERANCE_MS: 500,
  /** Larger than any real upload, so a side past it is a bug, not a photo. */
  MAX_SIDE_PX: 20_000,
} as const
