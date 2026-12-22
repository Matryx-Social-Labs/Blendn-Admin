import { PrismaClient, type user_role, type connection_intent } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import bcrypt from "bcryptjs"
import { phoneCheckInRadius } from "../lib/geofence"
import { syncOccurrences } from "../lib/occurrences"
import { openSession } from "../lib/presence-sessions"
import { storedBodyFor } from "../lib/push-notifications"
import { normaliseSponsorName } from "../lib/sponsor-name"
import { ensureOrgBrand, ensurePendingBrandClaim, findBrandByName } from "./seed-brand"
import { seedMatrixMarkers, seedTaxonomy } from "./seed-admin-world"
import { describeLive, describeRefresh, refreshSeededEvent } from "./seed-occurrences"
import { leaveOtherRooms } from "./seed-one-room"
import { cover, mirrorToTigris, RETIRED_COVER_HOST, revivedCover, SEED_BUCKET, stayedHotlinked } from "./seed-media"
import { ensureTestAccounts, environmentRefusal, TEST_ACCOUNTS, upsertOrg } from "./test-accounts"
import { realEventsWhere } from "../lib/event-kind"
import { closeDb } from "../lib/db"

/**
 * A world the QA team can actually test against.
 *
 * Two things made the existing setup unusable for a test pass, and both would
 * have produced bug reports against working code.
 *
 * ## 1. A role is not access
 *
 * `lib/rbac.ts` is **organisation-shaped**. `eventPermissions` denies everything
 * when the actor has no memberships:
 *
 *     const orgs = new Set((actor.orgIds ?? []).filter(Boolean))
 *     if (orgs.size === 0) return DENIED          // rbac.ts:95
 *
 * `scripts/create-dashboard-user.ts` creates a user with a role and no
 * organisation. So an organiser account made with it is denied on every event,
 * sees empty screens throughout, and looks exactly like a broken dashboard.
 *
 * `scripts/test-accounts.ts` seeds the orgs and the memberships, which is what
 * actually grants access, for the four role accounts people sign in as:
 *
 *     Nightshift Collective   ← organiser is a member.   Runs the events.
 *     Indiranagar Hospitality Group   ← venue owner is a member. Owns the buildings.
 *
 * Those two being **separate** is the point. It is the only way to test the row
 * that is easiest to get wrong: a venue owner may *operate* an event in their
 * building — chat, moderation, attendees — and may **not** edit it.
 *
 * ## 2. One event, in one city, tests almost nothing
 *
 * The city picker, "coming soon", age gating, nightlife, distance sorting and
 * polygon check-in are all unexercisable against a single Bengaluru event. The
 * world below exists so each of those has both a positive and a negative case —
 * a suite where everything passes by default is not a suite.
 *
 * Run:
 *   DATABASE_URL=... npx tsx scripts/seed-qa.ts                   # dry run
 *   DATABASE_URL=... npx tsx scripts/seed-qa.ts --apply
 *   DATABASE_URL=... npx tsx scripts/seed-qa.ts --refresh-times   # a live event again, nothing reset
 *
 * Idempotent: emails and slugs are stable, so re-running resets passwords and
 * leaves the world where it was rather than duplicating it.
 *
 * **Staging only.** It prints the database host before doing anything so a
 * misdirected run is visible before it writes, not after.
 */

const db = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
})

const APPLY = process.argv.includes("--apply")
const REFRESH_TIMES = process.argv.includes("--refresh-times")

/**
 * One password for every seeded account, and **required** to write.
 *
 * This used to fall back to a random password per run. On 2026-09-22 a run
 * without the variable gave every account a fresh random one, and every tester
 * reading SCRUM-1 was locked out for ~27 hours. The role accounts' password
 * now lives on Railway staging as `SEED_PASSWORD` and is re-asserted on every
 * deploy (`scripts/test-accounts.ts`); a seed run that rotated it anyway would
 * lock everybody out until the next deploy. The dry run needs no password.
 */
const SEED_PASSWORD = process.env.SEED_PASSWORD?.trim() ?? ""
const HASH_COST = 12

/* -------------------------------------------------------------------------- */
/* The world                                                                   */
/* -------------------------------------------------------------------------- */

const CITY = {
  bengaluru: { name: "Bengaluru", lat: 12.9716, lng: 77.5946, tz: "Asia/Kolkata" },
  mumbai: { name: "Mumbai", lat: 19.076, lng: 72.8777, tz: "Asia/Kolkata" },
  /** Saarbrücken, because that is where the reporter is — it makes the
   *  "you're in X, switch?" banner and the resume policy testable at all. */
  saarbruecken: { name: "Saarbrücken", lat: 49.2402, lng: 6.9969, tz: "Europe/Berlin" },
} as const

/** The claimant's organisation: a sponsor with no brand yet (SCRUM-465). */
const CLAIMANT_ORG = "Third Wave Coffee Roasters"

/**
 * Organisations for the shell's personas (step 14), each belonging to nobody
 * else, so a persona never changes what the role accounts see.
 *
 * The sidebar names the organisation you act for — the oldest live membership
 * — and counts the rest; a member of a suspended organisation is told on every
 * page. Neither is visible on the role accounts, who each belong to exactly
 * one live organisation.
 */
const PERSONA_ORGS = {
  older: "Lantern Lane Events",
  newer: "Monsoon Club",
  live: "Sunday Supper Club",
  suspended: "Retired Rooms Co",
  secondVenue: "Koramangala Social House",
  // The negative control's own, empty organisation (SCRUM-1247: a dashboard is a membership).
  outsider: "Quiet Corner Collective",
} as const

const ACCOUNTS = [
  /*
   * The three product owners, by name — their own admin accounts, so the audit
   * log can say who did a thing. Seed data is attributed to `admin@`, not to
   * them; testing is done as the role accounts in `test-accounts.ts`.
   */
  {
    key: "sagar",
    email: "sagar.kishore@blendn.app",
    name: "Sagar Kishore",
    role: "app_admin" as user_role,
    note: "Product owner. Full admin.",
  },
  {
    key: "hemanth",
    email: "hemanth.ramesh@blendn.app",
    name: "Hemanth Ramesh",
    role: "app_admin" as user_role,
    note: "Product owner. Full admin.",
  },
  {
    key: "likhith",
    email: "likhith.gowda@blendn.app",
    name: "Likhith Gowda",
    role: "app_admin" as user_role,
    note: "Product owner. Full admin.",
  },
  {
    key: "outsider",
    email: "daniel.weber@blendn.app",
    name: "Daniel Weber",
    role: "organizer" as user_role,
    /**
     * The negative control, and the account most likely to be mistaken for a
     * bug. It owns an organisation of its own with nothing in it, so every
     * other organisation's event denies it. That is correct behaviour and there
     * must be an account that proves it — otherwise "organiser can edit" passes
     * without anyone checking that "some other organiser cannot". An org of its
     * own, not none: since SCRUM-1247 a dashboard is a membership, and an
     * account with none cannot sign in to prove anything.
     */
    note: `NEGATIVE CONTROL. Owner of ${PERSONA_ORGS.outsider}, empty — must be denied on every other org's event.`,
  },
  {
    key: "claimant",
    email: "rhea.kapoor@blendn.app",
    name: "Rhea Kapoor",
    role: "sponsor" as user_role,
    /**
     * A sponsor whose organisation has no brand yet, so its claim on Third
     * Wave is one the product would file and the admin can approve. sponsor@
     * cannot be the claimant: its organisation owns Blue Tokai (SCRUM-465).
     */
    note: "Sponsor, org with no brand. Filed the pending Third Wave claim.",
  },
  /*
   * Personas for the dashboard shell (step 14). Each is in organisations of
   * its own; see PERSONA_ORGS.
   */
  {
    key: "multiOrg",
    email: "ishaan.multi@blendn.app",
    name: "Ishaan Mehta",
    role: "organizer" as user_role,
    note: `Organiser in two live orgs: ${PERSONA_ORGS.older} (joined first) and ${PERSONA_ORGS.newer}. The card names the first, "+1 more".`,
  },
  {
    key: "partSuspended",
    email: "tara.suspended@blendn.app",
    name: "Tara Nair",
    role: "organizer" as user_role,
    note: `Organiser in ${PERSONA_ORGS.live} (live) and ${PERSONA_ORGS.suspended} (suspended). The card names the live one; the suspension notice shows.`,
  },
  {
    key: "onlySuspended",
    email: "omar.suspended@blendn.app",
    name: "Omar Siddiqui",
    role: "organizer" as user_role,
    note: `Organiser only in ${PERSONA_ORGS.suspended} (suspended). A suspended org grants no dashboard (SCRUM-1247): refused at sign-in.`,
  },
  {
    key: "secondVenueOwner",
    email: "kabir.venue@blendn.app",
    name: "Kabir Shah",
    role: "venue_owner" as user_role,
    note: `A second venue owner (${PERSONA_ORGS.secondVenue}, no venues): the venue-owners list has a row that is not venue.owner@'s own.`,
  },
] as const

/**
 * People to fill the rooms.
 *
 * Attendees are mobile-only — `canAccessDashboard` bounces them — but nothing
 * about chat, matching, check-in, occupancy or any organiser number can be
 * exercised without real rows behind them. Six is enough to cross the
 * disclosure floor of five and still have a room that sits under it.
 */
const ATTENDEES = [
  { email: "ananya.b@blendn.app", name: "Ananya Bhat", age: 27 },
  { email: "rohan.d@blendn.app", name: "Rohan Desai", age: 31 },
  { email: "kavya.n@blendn.app", name: "Kavya Nair", age: 24 },
  { email: "imran.q@blendn.app", name: "Imran Qureshi", age: 29 },
  { email: "sneha.p@blendn.app", name: "Sneha Pillai", age: 35 },
  { email: "vikram.s@blendn.app", name: "Vikram Shetty", age: 22 },
  /* Under 18, so the age gate has something to refuse rather than only
     something to admit. */
  { email: "teen.tester@blendn.app", name: "Aarav Menon", age: 16 },
] as const

const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000)

/**
 * Each row exists to make one thing testable, and several exist to make a
 * *failure* testable — a draft and a private event must never reach an
 * attendee, and there is no way to prove that without seeding them.
 */
const EVENTS = [
  { slug: "sunset-sessions-humming-tree", title: "Sunset Sessions at The Humming Tree",
    city: "bengaluru", venue: "circle",
    startsIn: 48, hours: 3, status: "published", visibility: "public", media: "rooftop", minAge: null,
    category: "music-live-gigs", why: "The everything-works case. Circle geofence, cover image, future." },
  { slug: "premier-league-chinnaswamy", title: "Premier League Screening — Chinnaswamy",
    city: "bengaluru", venue: "polygon",
    startsIn: 72, hours: 4, status: "published", visibility: "public", media: "stadium", minAge: null,
    category: "sports-football-screening",
    why: "Polygon check-in, and the shortfall message for a non-circular venue." },
  { slug: "after-hours-neon-cathedral", title: "After Hours: Neon Cathedral",
    city: "bengaluru", venue: "circle",
    startsIn: 96, hours: 5, status: "published", visibility: "public", media: "neon", minAge: 18,
    category: "nightlife-parties", why: "Age gating. Must be hidden from an under-18 profile." },
  { slug: "basement-six-residents", title: "Basement Six — Resident DJs",
    city: "bengaluru", venue: "circle",
    startsIn: 120, hours: 4, status: "published", visibility: "public", media: "club", minAge: null,
    category: "nightlife-dj-sets", why: "The Nightlife section, which groups on the PARENT slug." },
  { slug: "morning-ragas-chowdiah", title: "Morning Ragas at Chowdiah",
    city: "bengaluru", venue: "circle",
    startsIn: 130, hours: 2, status: "published", visibility: "public", media: "recital", minAge: null,
    category: "music-classical-and-carnatic",
    why: "Must NOT appear under Nightlife. The old substring match filed it as a party." },
  { slug: "koramangala-open-mic", title: "Koramangala Open Mic",
    city: "bengaluru", venue: "circle",
    startsIn: 60, hours: 2, status: "published", visibility: "public", media: null, minAge: null,
    category: "music-open-mic", why: "The coverless card. Used to render as an empty grey rectangle." },
  { slug: "founders-filter-coffee", title: "Founders & Filter Coffee",
    city: "bengaluru", venue: "circle",
    startsIn: -0.5, hours: 3, status: "published", visibility: "public", media: "coffee", minAge: null,
    category: "networking-founders", why: "Check-in is only possible while an event is on." },
  { slug: "monsoon-flea-market", title: "Monsoon Flea Market",
    city: "bengaluru", venue: "circle",
    startsIn: -200, hours: 3, status: "published", visibility: "public", media: "market", minAge: null,
    category: "markets-fairs-flea-markets",
    why: "Must NOT appear in discovery. Only with includePast." },
  { slug: "diwali-rooftop-unannounced", title: "Diwali Rooftop",
    city: "bengaluru", venue: "circle",
    startsIn: 80, hours: 2, status: "draft", visibility: "public", media: "rooftop", minAge: null,
    category: null, why: "NEGATIVE. A draft reaching an attendee is a leak, not a display bug." },
  { slug: "private-listening-session", title: "Private Listening Session",
    city: "bengaluru", venue: "circle",
    startsIn: 85, hours: 2, status: "published", visibility: "private", media: "club", minAge: null,
    category: null, why: "NEGATIVE. Same class as the draft." },
  { slug: "bandra-supper-club", title: "Bandra Supper Club", city: "mumbai", venue: null,
    startsIn: 50, hours: 3, status: "published", visibility: "public", media: "supper", minAge: null,
    category: "food-drink-supper-clubs",
    why: "A second city. Without one, the picker cannot be tested at all." },
  { slug: "saarbruecken-language-exchange", title: "Saarbrücken Language Exchange",
    city: "saarbruecken", venue: null,
    startsIn: 55, hours: 3, status: "published", visibility: "public", media: "language", minAge: null,
    category: "community-language-exchange",
    why: "Makes the switch banner and the resume policy testable from a device in Germany." },

  /*
   * The two the world was missing.
   *
   * A multi-day event is the only way to exercise occurrences — `findFirst` on
   * a per-event key is nondeterministic across days, which is the bug that
   * moved per-event preferences into their own table.
   *
   * And a Social event exercises the parent this product exists for. Without
   * one, the category most likely to be filtered on has nothing behind it.
   */
  { slug: "design-week-bengaluru", title: "Design Week Bengaluru", city: "bengaluru", venue: "circle",
    startsIn: 168, hours: 30, status: "published", visibility: "public", media: "design", minAge: null,
    category: "arts-culture-exhibitions",
    why: "Multi-day. Occurrences, and the per-day check-in key." },
  { slug: "speed-dating-church-street", title: "Speed Dating on Church Street",
    city: "bengaluru", venue: "circle",
    startsIn: 90, hours: 2, status: "published", visibility: "public", media: "social", minAge: 18,
    category: "social-speed-dating",
    why: "The Social parent — the category this product is actually for." },
] as const

/**
 * A distinct asset per event, at the size `docs/MEDIA.md` specifies.
 *
 * One shared cover across every row was the previous state, and it hid two
 * whole classes of problem: you cannot see a crop going wrong when every card
 * crops the same photograph, and you cannot tell a card that failed to load
 * from one that loaded the same image as its neighbour.
 *
 * Square at 2048, so it is the master shape organisers are asked for rather
 * than a shape that happens to fit one slot. Chosen by subject — see `cover`.
 */
/**
 * Rows this script created under its previous names, retired on sight.
 *
 * The upsert key is the slug, so renaming `qa-baseline-blr` to
 * `sunset-sessions-humming-tree` did not rename anything — it created a second
 * event and left the first one published. Staging ended up with both, and the
 * feed showed "QA Baseline — Bengaluru" next to the event that replaced it.
 *
 * Soft-deleted rather than destroyed: `deleted_at` is what every read path
 * already filters on, and a hard delete would cascade through check-ins and
 * chat that a tester may be halfway through looking at.
 *
 * This list is disposable. Once no environment has these slugs it can go, and
 * anything still here is an environment nobody has re-seeded.
 */
const RETIRED_SLUGS = [
  "qa-baseline-blr",
  "qa-polygon-stadium",
  "qa-age-gated",
  "qa-nightlife",
  "qa-classical",
  "qa-no-cover",
  "qa-live-now",
  "qa-ended",
  "qa-draft",
  "qa-private",
  "qa-mumbai",
  "qa-saarbruecken",
]

/**
 * Which events serve their media from **our** bucket rather than someone else's.
 *
 * Both paths have to be testable because both will exist. An organiser
 * uploading a file produces a Tigris URL; an organiser pasting a link (once the
 * dashboard offers that — it does not yet, see the media editor task) produces
 * a foreign one. They fail differently: a foreign URL can 404, rate-limit, go
 * HTTP-only or vanish, and none of that can happen to a bucket we own.
 *
 * A world seeded entirely one way tests half the product. These slugs are
 * mirrored into Tigris; everything else stays hotlinked.
 */
const TIGRIS_HOSTED = new Set([
  "sunset-sessions-humming-tree",
  "after-hours-neon-cathedral",
  "morning-ragas-chowdiah",
  "founders-filter-coffee",
  "bandra-supper-club",
  "design-week-bengaluru",
])

/**
 * Clips, on two events rather than all of them.
 *
 * A feed where every card plays is not the feed anybody will have, and it hides
 * the case that actually needs testing: a still card next to a playing one,
 * which is where a mismatched poster or a wrong aspect shows up.
 */
const CLIPS: Record<string, { url: string; width: number; height: number; duration_ms: number }> = {
  // Sizes probed with ffprobe (task 30): the app picks a card's fit from them before the bytes land.
  "sunset-sessions-humming-tree": {
    url: "https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/720/Big_Buck_Bunny_720_10s_1MB.mp4",
    width: 1280,
    height: 720,
    duration_ms: 10000,
  },
  "basement-six-residents": {
    url: "https://test-videos.co.uk/vids/jellyfish/mp4/h264/720/Jellyfish_720_10s_1MB.mp4",
    width: 1280,
    height: 720,
    duration_ms: 10010,
  },
}

/**
 * An event's cover and clip, resolved the same way by `--apply` and
 * `--refresh-times`. Half the world serves its media from our bucket, half
 * from someone else's — see `TIGRIS_HOSTED`. Both paths exist in the product
 * and they fail differently, so a world seeded entirely one way tests half of
 * it. The clip has no poster: only its own first frame is right, and the
 * cover around a letterboxed clip was SCRUM-1066.
 */
async function seededMedia(spec: (typeof EVENTS)[number]) {
  if (!spec.media) return { coverUrl: null, clipUrl: null, clip: null, hotlinked: [] as string[] }
  const ours = TIGRIS_HOSTED.has(spec.slug)
  const coverKey = `seed/${spec.slug}/cover.jpg`
  const clipKey = `seed/${spec.slug}/clip.mp4`
  const coverUrl = ours ? await mirrorToTigris(cover(spec.media), coverKey, "image/jpeg") : cover(spec.media)
  const clip = CLIPS[spec.slug]
  const clipUrl = !clip ? null : ours ? await mirrorToTigris(clip.url, clipKey, "video/mp4") : clip.url
  // Only ours can have stayed hotlinked; the rest are meant to be.
  const hotlinked = ours ? stayedHotlinked([{ key: coverKey, url: coverUrl }, { key: clipKey, url: clipUrl }]) : []
  return { coverUrl, clipUrl, clip: clip ?? null, hotlinked }
}

/** Say it once, loudly, at the end of a run — see `stayedHotlinked` (SCRUM-288). */
function reportHotlinked(keys: readonly string[]): void {
  if (keys.length === 0) return
  console.log(
    `\n!! ${keys.length} object(s) meant for ${SEED_BUCKET} stayed hotlinked:\n     ${keys.join("\n     ")}\n` +
      `   Run again with the Tigris variables from Railway — docs/agents/TEST-PLAN.md §4.\n`
  )
}

/**
 * `--refresh-times`: put the seeded events back at their offsets from now, and
 * their covers and clips back on the seed's current source — nothing else.
 *
 * The media is here because a cover host can die under a running world
 * (loremflickr, 2026-09-24, SCRUM-285), and the only other way to re-point the
 * rows was `--apply`, which resets everyone's rooms. Covers are the seed's, not
 * a tester's: a cover changed on the dashboard is put back, as `--apply` would.
 *
 * An event is live for three hours after a seed run, and `--apply` resets
 * every room's memberships, bans and moderation state under whoever is testing
 * (docs/agents/TEST-PLAN.md §4). This gives the sessions a live event back
 * without resetting anyone's world. Occurrences go through the product's own
 * writer, so check-in can resolve the day. A room the archive sweep closed is
 * reopened with its `left` members active again: the sweep moved active and
 * muted members alike to `left`, so a mute from before the close is not
 * restored. Bans are never touched — the sweep leaves them, and so does this.
 */
async function refreshTimes() {
  const hotlinked: string[] = []
  const live: string[] = []
  const now = new Date()
  for (const spec of EVENTS) {
    const start = hoursFromNow(spec.startsIn)
    const end = hoursFromNow(spec.startsIn + spec.hours)
    const { coverUrl, clipUrl, clip, hotlinked: left } = await seededMedia(spec)
    const result = await refreshSeededEvent(
      db,
      spec.slug,
      { start, end, data: { cover_image_url: coverUrl } },
      (event) => syncOccurrences(event.id, start, end, event.timezone)
    )
    console.log(describeRefresh(spec.slug, result, start))
    if (result.status !== "moved") continue

    hotlinked.push(...left)
    if (clipUrl && clip) {
      await db.event_media.updateMany({
        where: { event_id: result.eventId, type: "video" },
        data: { url: clipUrl, thumbnail_url: null, width: clip.width, height: clip.height, duration_ms: clip.duration_ms },
      })
    }
    if (start <= now && end > now) live.push(spec.slug)
  }
  console.log(describeLive(live))
  await reviveCopiedCovers()
  reportHotlinked(hotlinked)
}

/**
 * Copies of seeded covers that are not the seed's rows — dashboard duplicates,
 * hand-made test events — still pointing at the retired host. Nothing else
 * about those events is touched.
 */
async function reviveCopiedCovers() {
  const events = await db.events.findMany({
    where: { cover_image_url: { contains: RETIRED_COVER_HOST, mode: "insensitive" }, ...realEventsWhere },
    select: { id: true, slug: true, cover_image_url: true },
  })
  for (const e of events) {
    const url = revivedCover(e.cover_image_url)
    if (!url) continue
    await db.events.update({ where: { id: e.id }, data: { cover_image_url: url } })
    console.log(`  ${e.slug.padEnd(34)} cover revived`)
  }
  const posters = await db.event_media.findMany({
    where: { thumbnail_url: { contains: RETIRED_COVER_HOST, mode: "insensitive" } },
    select: { id: true, thumbnail_url: true },
  })
  for (const m of posters) {
    const url = revivedCover(m.thumbnail_url)
    if (url) await db.event_media.update({ where: { id: m.id }, data: { thumbnail_url: url } })
  }
}

/* -------------------------------------------------------------------------- */

async function main() {
  const host = (() => {
    try {
      return new URL(process.env.DATABASE_URL ?? "").host
    } catch {
      return "(unparseable DATABASE_URL)"
    }
  })()

  console.log(`\ndatabase: ${host}`)
  console.log(
    REFRESH_TIMES
      ? "mode:     REFRESH TIMES — event times, closed rooms and seeded media only\n"
      : APPLY
        ? "mode:     APPLY — this will write\n"
        : "mode:     dry run\n"
  )

  if (REFRESH_TIMES) {
    const refusal = environmentRefusal(process.env)
    if (refusal) {
      console.error(`REFUSING: ${refusal}`)
      process.exitCode = 1
      return
    }
    await refreshTimes()
    return
  }

  if (!APPLY) {
    console.log("Would create:")
    console.log(`  4 organisations, ${TEST_ACCOUNTS.length + ACCOUNTS.length} dashboard accounts, ${ATTENDEES.length} attendees,`)
    console.log(`  3 venues, ${EVENTS.length} events, plus curated events, claims in every state,`)
    console.log(`  applications in every state, check-ins, chat, sponsors and city demand`)
    for (const a of [...TEST_ACCOUNTS, ...ACCOUNTS]) console.log(`    ${a.role.padEnd(12)} ${a.email}`)
    for (const e of EVENTS) console.log(`    ${e.slug.padEnd(22)} ${e.why}`)
    console.log("\nRe-run with --apply to write.\n")
    return
  }

  if (!SEED_PASSWORD) {
    console.error("REFUSING: set SEED_PASSWORD — the same value as on Railway staging for staging.")
    process.exitCode = 1
    return
  }

  // ── the role accounts, their organisations and memberships ───────────────
  const { users: roleUsers, orgs } = await ensureTestAccounts(db, SEED_PASSWORD)
  const users: Record<string, string> = { ...roleUsers }
  const created: { email: string; role: string; org: string; note: string }[] =
    TEST_ACCOUNTS.map((a) => ({
      email: a.email,
      role: a.role,
      org: a.org ? orgs[a.org].display_name : "— none —",
      note: a.note,
    }))

  // ── the named accounts ───────────────────────────────────────────────────
  for (const account of ACCOUNTS) {
    const hashed = await bcrypt.hash(SEED_PASSWORD, HASH_COST)

    const user = await db.user.upsert({
      where: { email: account.email },
      update: { password: hashed, role: account.role, deletedAt: null, suspended_at: null },
      create: {
        email: account.email,
        name: account.name,
        password: hashed,
        role: account.role,
        emailVerified: new Date(),
      },
    })
    users[account.key] = user.id

    /*
     * A profile with an age, because the mobile side needs one and because age
     * gating cannot be tested without a viewer whose age is known. 30 clears
     * every `min_age` the seed uses; testing the *refusal* means editing this
     * profile down, which the ticket says to do rather than seeding a second
     * account nobody would remember to keep in step.
     */
    await db.profiles.upsert({
      where: { id: user.id },
      update: {},
      create: { id: user.id, name: account.name, age: 30 },
    })

    created.push({ email: account.email, role: account.role, org: "— none —", note: account.note })
  }

  // ── venues ───────────────────────────────────────────────────────────────
  const blr = CITY.bengaluru
  const circle = await upsertVenue({
    slugName: "The Humming Tree",
    city: blr.name,
    lat: blr.lat,
    lng: blr.lng,
    ownerOrgId: orgs.venues.id,
    ownerId: users.venue,
    geofence: { type: "circle", lat: blr.lat, lng: blr.lng, radius: 40, buffer: 20 },
  })
  const polygon = await upsertVenue({
    slugName: "M. Chinnaswamy Stadium",
    city: blr.name,
    lat: 12.9788,
    lng: 77.5996,
    ownerOrgId: orgs.venues.id,
    ownerId: users.venue,
    // ~200m square. Big enough that a centre-point radius would be wrong, which
    // is the whole reason polygons exist.
    geofence: {
      type: "polygon",
      buffer: 25,
      ring: [
        [12.9779, 77.5987],
        [12.9797, 77.5987],
        [12.9797, 77.6005],
        [12.9779, 77.6005],
      ],
    },
  })
  const unclaimed = await upsertVenue({
    slugName: "Church Street Social",
    city: blr.name,
    lat: 12.965,
    lng: 77.59,
    ownerOrgId: null,
    ownerId: null,
    geofence: null,
  })

  // The taxonomy the events below are tagged with (see seed-admin-world.ts).
  await seedTaxonomy(db)

  // ── events ───────────────────────────────────────────────────────────────
  const hotlinked: string[] = []
  for (const spec of EVENTS) {
    const { coverUrl, clipUrl, clip, hotlinked: left } = await seededMedia(spec)
    hotlinked.push(...left)

    const city = CITY[spec.city as keyof typeof CITY]
    const venue = spec.venue === "circle" ? circle : spec.venue === "polygon" ? polygon : null
    const start = hoursFromNow(spec.startsIn)

    const event = await db.events.upsert({
      where: { slug: spec.slug },
      update: {
        title: spec.title,
        start_time: start,
        end_time: hoursFromNow(spec.startsIn + spec.hours),
        status: spec.status as never,
        visibility: spec.visibility as never,
        min_age: spec.minAge,
        /*
         * The media, on **update** as well as create.
         *
         * This clause used to carry only the times and the flags, so an event's
         * cover was written once when the row was born and never again. Every
         * later run refreshed the dates and left the picture — which is how a
         * world "reseeded" three times still served the images from the first
         * run, and why swapping the image source appeared to do nothing at all.
         *
         * The symptom is the worst kind: the script prints success, the dates
         * really did move, and only the pictures are stale.
         */
        cover_image_url: coverUrl,
        deleted_at: null,
      },
      create: {
        slug: spec.slug,
        title: spec.title,
        description: `${spec.why}\n\nSeeded by scripts/seed-qa.ts. Safe to modify.`,
        start_time: start,
        end_time: hoursFromNow(spec.startsIn + spec.hours),
        timezone: city.tz,
        status: spec.status as never,
        visibility: spec.visibility as never,
        min_age: spec.minAge,
        cover_image_url: coverUrl,
        city: city.name,
        latitude: venue?.latitude ?? city.lat,
        longitude: venue?.longitude ?? city.lng,
        /*
         * Omitted rather than `?? undefined`, which `strictUndefinedChecks`
         * refuses. A venue without a fence means "this event has none", and an
         * absent key is how you say that on a create.
         */
        ...(venue?.geofence != null && { geofence: venue.geofence }),
        // Covers the venue's area and buffer (SCRUM-350). A flat 60 left the
        // app judging the ~200 m Chinnaswamy outline by a 60 m circle.
        check_in_radius:
          phoneCheckInRadius({
            geofence: venue?.geofence ?? null,
            latitude: venue?.latitude ?? city.lat,
            longitude: venue?.longitude ?? city.lng,
          }) ?? 60,
        venue_id: venue?.id ?? null,
        venue_name: venue?.name ?? `${city.name} public space`,
        organizer_id: users.organiser,
        organizer_org_id: orgs.events.id,
      },
    })

    /*
     * Occurrences, through the same writer the product uses.
     *
     * `resolveOccurrence` is what check-in asks "which day is this?", and it
     * answers `none` for an event with no occurrence rows. The route treats
     * `none` as `too_late` — so **an event two days in the future refused
     * check-in with "Event has already ended"**, and recorded the refusal as
     * `too_late`, which is a real signal on the curation-health screen.
     *
     * The route's comment says every event has at least one occurrence and it
     * is right about the product: `POST /api/events` calls `syncOccurrences`.
     * It was wrong about the seeded world, because this script wrote `events`
     * rows directly and only built occurrences for the two it wanted check-ins
     * on. So the fixture quietly disagreed with the thing it exists to
     * represent, in the one mechanic the product cannot do without.
     *
     * Calling the real writer rather than inserting rows here is the point: a
     * fixture that hand-rolls what production computes is a second
     * implementation, and it will drift again.
     */
    await syncOccurrences(
      event.id,
      start,
      hoursFromNow(spec.startsIn + spec.hours),
      city.tz
    )

    /*
     * The clip, as an `event_media` row rather than a column.
     *
     * `event_media` has carried `type: image | video | document`, a `url`, a
     * `thumbnail_url` and an `order` all along, and `GET /events` serves all
     * five — so video needed no schema change. The app reads the first `video`
     * row via `lib/feedMedia.ts`.
     *
     * `thumbnail_url` is null: a poster must be the clip's own first frame
     * (docs/MEDIA.md), and the event's cover is another picture that showed
     * around the letterboxed clip in the app's hero (SCRUM-1066). The app
     * shows a posterless clip on its dark surface until the first frame.
     */
    if (clipUrl && clip) {
      const existing = await db.event_media.findFirst({
        where: { event_id: event.id, type: "video" },
      })
      const data = {
        event_id: event.id,
        type: "video" as const,
        url: clipUrl,
        thumbnail_url: null,
        width: clip.width,
        height: clip.height,
        duration_ms: clip.duration_ms,
        order: 0,
      }
      if (existing) await db.event_media.update({ where: { id: existing.id }, data })
      else await db.event_media.create({ data })
    }

    if (spec.category) {
      const category = await db.categories.findUnique({ where: { slug: spec.category } })
      if (category) {
        await db.event_categories.upsert({
          where: { event_id_category_id: { event_id: event.id, category_id: category.id } },
          update: { primary: true },
          create: { event_id: event.id, category_id: category.id, primary: true },
        })
      } else {
        // Not fatal: the taxonomy may not be seeded here. Say so rather than
        // silently producing an event that will fail its category test.
        console.log(`  !  category "${spec.category}" not found — run seed:categories`)
      }
    }
  }

  // ── attendees ────────────────────────────────────────────────────────────
  /*
   * Seeded with a profile and an age, because every gate downstream reads one.
   * Not printed with individual passwords below -- they share the seed password
   * and a tester needs the list, not seven credential blocks.
   */
  const attendeeIds: string[] = []
  /*
   * A complete profile per attendee — name, age, ≥2 interests, ≥1 intent — so
   * matching and the board work out of the box. Without this, seed accounts
   * have an empty interest graph (matching ranks on it, so every card is
   * blank) and fail the board's complete-profile gate: both primitives look
   * broken on a fresh seed. The graph is client-written in production; the seed
   * has to stand in for onboarding.
   *
   * Interests are drawn from a rotating window over the same pool, so adjacent
   * attendees share categories and matching has a real signal to rank on rather
   * than everyone being equidistant.
   */
  const leafCats = await db.categories.findMany({
    where: { parent_id: { not: null } },
    orderBy: { slug: "asc" },
    take: 8,
    select: { id: true },
  })
  const INTENT_POOL: connection_intent[][] = [
    ["networking", "friendship"],
    ["dating", "just_here"],
    ["friendship"],
    ["networking", "dating"],
  ]

  for (let ai = 0; ai < ATTENDEES.length; ai++) {
    const a = ATTENDEES[ai]
    const hashed = await bcrypt.hash(SEED_PASSWORD, HASH_COST)
    const u = await db.user.upsert({
      where: { email: a.email },
      // `password` here too. The dashboard upsert above resets it on every
      // run; this one did not, so an attendee kept whatever random password
      // its first seed generated and the "same password" promised below was
      // false for every re-seed — the mobile sign-in a tester was given
      // never worked.
      update: { password: hashed, role: "attendee", deletedAt: null, suspended_at: null },
      create: {
        email: a.email,
        name: a.name,
        password: hashed,
        role: "attendee",
        emailVerified: new Date(),
      },
    })
    /*
     * `onboarded: true`, because the activation funnel's stages are nested
     * subsets on purpose -- "checked in" counts users who are onboarded AND
     * RSVP'd AND checked in. Seed only the check-ins and every stage below the
     * first reads zero, which looks like a broken funnel rather than a thin
     * world.
     */
    const intent = INTENT_POOL[ai % INTENT_POOL.length]
    await db.profiles.upsert({
      where: { id: u.id },
      update: { age: a.age, onboarded: true, intent_default: intent },
      create: { id: u.id, name: a.name, age: a.age, onboarded: true, intent_default: intent },
    })

    // Three interests from a rotating window, so neighbours overlap. Idempotent:
    // clear this user's rows first, then create, so a re-seed does not stack.
    if (leafCats.length >= 3) {
      const picks = [0, 1, 2].map((k) => leafCats[(ai + k) % leafCats.length].id)
      await db.user_interests.deleteMany({ where: { user_id: u.id } })
      await db.user_interests.createMany({
        data: picks.map((category_id) => ({ user_id: u.id, category_id })),
        skipDuplicates: true,
      })
    }
    attendeeIds.push(u.id)
  }

  // ── check-ins, so the numbers have rows to count ─────────────────────────
  /*
   * `event_check_ins.occurrence_id` is NOT NULL, so an occurrence has to exist
   * first. The product creates them lazily through `resolveOccurrence`; here
   * they are written directly, keyed on the event's own start date.
   *
   * Two events get them, deliberately:
   *
   *   founders-filter-coffee  is happening NOW  -> live occupancy, the ops tick
   *   monsoon-flea-market     finished          -> turn-up, no-show, repeat
   *
   * Six people at the live one and four at the finished one, with one person in
   * both -- so "came back for a 2nd event" has exactly one true answer, which
   * is the figure that read wrong for the product's whole life.
   */
  const occurrenceFor = async (slug: string) => {
    const ev = await db.events.findUnique({
      where: { slug },
      select: { id: true, start_time: true, end_time: true },
    })
    if (!ev) return null
    const day = new Date(
      Date.UTC(ev.start_time.getUTCFullYear(), ev.start_time.getUTCMonth(), ev.start_time.getUTCDate())
    )
    const existing = await db.event_occurrences.findFirst({
      where: { event_id: ev.id, occurs_on: day },
    })
    if (existing) return { event: ev, occurrence: existing }
    const occurrence = await db.event_occurrences.create({
      data: { event_id: ev.id, occurs_on: day, start_time: ev.start_time, end_time: ev.end_time },
    })
    return { event: ev, occurrence }
  }

  const checkInto = async (slug: string, userIds: string[], status: "checked_in" | "checked_out") => {
    const slot = await occurrenceFor(slug)
    if (!slot) return 0
    let n = 0
    for (const userId of userIds) {
      if (status === "checked_in") await leaveOtherRooms(db, userId, slot.occurrence.id, slot.event.start_time)
      await db.event_check_ins.upsert({
        where: {
          occurrence_id_user_id: { occurrence_id: slot.occurrence.id, user_id: userId },
        },
        /*
         * Seen now, as a door stamps it (D-065): a freshly seeded room reads as here for its first
         * 30 minutes (CONFIRMED_WINDOW_MINUTES), then "here earlier", because seeded people never ping.
         * Re-run the seed, or ping as one of them, to bring a room back.
         */
        update: { status, ...(status === "checked_in" && { last_seen_at: new Date() }) },
        create: {
          event_id: slot.event.id,
          occurrence_id: slot.occurrence.id,
          user_id: userId,
          kind: "attendee",
          status,
          check_in_time: slot.event.start_time,
          ...(status === "checked_in" && { last_seen_at: new Date() }),
          // Written when they arrived, as a real check-in is: it is what settles a night for its hosts (SCRUM-887).
          created_at: slot.event.start_time,
          check_out_time: status === "checked_out" ? slot.event.end_time : null,
        },
      })
      /*
       * A real check-in opens a presence session as well (`openSession` in the
       * checkin route), and the dashboard's "inside" figure reads that table,
       * not `event_check_ins`. Seeding only the check-in row put 6 people on
       * the phone's Grid and 0 on the organiser's Rooms page for the same room.
       */
      if (status === "checked_in") {
        const session = await openSession({
          eventId: slot.event.id,
          occurrenceId: slot.occurrence.id,
          userId,
          at: slot.event.start_time,
          source: "polling",
        })
        // Arrived at doors, still pinging: a session last seen at start_time
        // reads as stale after ten minutes and counts as nobody inside.
        await db.presence_sessions.update({
          where: { id: session.id },
          data: { last_seen_at: new Date() },
        })
      } else {
        await db.presence_sessions.updateMany({
          where: { occurrence_id: slot.occurrence.id, user_id: userId, departed_at: null },
          data: { departed_at: slot.event.end_time, departed_source: "user" },
        })
      }
      n++
    }
    return n
  }

  /*
   * RSVPs before check-ins, and deliberately MORE of them.
   *
   * Turn-up is attended / committed, so a world where everyone who RSVP'd also
   * came makes it permanently 100% and unfalsifiable. Two people say going and
   * do not turn up, which is what makes no-show a number rather than a zero.
   */
  const rsvpTo = async (slug: string, userIds: string[], status: "going" | "maybe" = "going") => {
    const ev = await db.events.findUnique({ where: { slug }, select: { id: true } })
    if (!ev) return 0
    let n = 0
    for (const userId of userIds) {
      await db.event_rsvps.upsert({
        where: { event_id_user_id: { event_id: ev.id, user_id: userId } },
        update: { status },
        create: { event_id: ev.id, user_id: userId, status },
      })
      n++
    }
    return n
  }
  const _rsvps =
    (await rsvpTo("founders-filter-coffee", attendeeIds)) +
    (await rsvpTo("sunset-sessions-humming-tree", attendeeIds.slice(0, 4), "maybe"))

  const _liveCheckIns = await checkInto("founders-filter-coffee", attendeeIds.slice(0, 6), "checked_in")
  // Person 0 is in both, and is the only true repeat attendee in the world.
  const _pastCheckIns = await checkInto("monsoon-flea-market", [attendeeIds[0], ...attendeeIds.slice(6)], "checked_out")

  /*
   * Somebody who attended TWO DAYS of one event.
   *
   * `event_check_ins` holds one row per person per day, and nine dashboard
   * sites once counted rows and called them people — so every figure on a
   * multi-day event was multiplied by the day count. W17 fixed it, and a
   * fixture only *proves* it stayed fixed if somebody in it attended twice.
   *
   * On a single-day world `rows == people`, and every assertion about counting
   * passes against code that counts either. The e2e that read these numbers
   * (deleted; `__tests__/integration/attendance.itest.ts` builds its own
   * two-day guest) refused to run without this, which is how its absence was
   * noticed (nothing checks this guest now): the previous world produced two rows per person only because two write paths
   * disagreed about which occurrence a check-in belonged to, and that artifact
   * disappeared the moment the seed started building occurrences properly.
   *
   * Design Week is the only genuinely multi-day event here — a span, so
   * `syncOccurrences` gives it a real occurrence per day rather than one
   * invented for the fixture.
   */
  const multiDay = await db.events.findUnique({
    where: { slug: "design-week-bengaluru" },
    select: { id: true, start_time: true },
  })
  let _multiDayCheckIns = 0
  if (multiDay) {
    const days = await db.event_occurrences.findMany({
      where: { event_id: multiDay.id },
      orderBy: { occurs_on: "asc" },
      take: 2,
    })
    // The same two people on both days: 4 rows, 2 people. Anything that
    // reports 4 is counting rows.
    for (const day of days) {
      for (const userId of attendeeIds.slice(0, 2)) {
        await db.event_check_ins.upsert({
          where: { occurrence_id_user_id: { occurrence_id: day.id, user_id: userId } },
          update: { status: "checked_out" },
          create: {
            event_id: multiDay.id,
            occurrence_id: day.id,
            user_id: userId,
            kind: "attendee",
            status: "checked_out",
            check_in_time: day.start_time,
            created_at: day.start_time,
            check_out_time: day.end_time,
          },
        })
        _multiDayCheckIns++
      }
    }
  }

  // ── a room with something in it ──────────────────────────────────────────
  const liveEvent = await db.events.findUnique({
    where: { slug: "founders-filter-coffee" },
    select: { id: true, title: true },
  })
  if (liveEvent) {
    /*
     * `status: "active"` on re-run, for the room and its members. The seed
     * moves this event to "live now" each time it runs; between runs the chat
     * lifecycle sweeper has archived the room and marked every member `left`,
     * and an upsert that touches neither re-seeds a live event whose room says
     * 0 in it and whose announcements reach 0 members.
     */
    const room = await db.chat_groups.upsert({
      where: { event_id: liveEvent.id },
      update: { status: "active" },
      create: { event_id: liveEvent.id, name: liveEvent.title, type: "event" },
    })
    /*
     * Pseudonyms live on `chat_group_members`, uniquely per room. Seeded
     * explicitly rather than left to the generator, so the world is stable
     * across runs and a screenshot in a bug report still matches.
     */
    const HANDLES = ["Cosmic Panda", "Quiet Otter", "Amber Fox", "Still Heron", "Vivid Moth", "Slow Comet"]
    const lines = [
      "anyone else here for the filter coffee or just me",
      "the corner table is free if anyone wants it",
      "second round is on me",
      "who is doing the talk at 4",
      "great turnout for a tuesday",
      "reach me on 98450 12345 if you get lost",
    ]
    /*
     * A handle may already belong to somebody who is no longer an attendee —
     * an erased account keeps its membership row (history survives erasure by
     * design) and therefore its pseudonym, and the room's unique is on
     * (chat_group_id, anonymous_name). The first re-seed after a deletion
     * drive died on exactly that. Hand out the handles that are free.
     */
    const members = await db.chat_group_members.findMany({
      where: { chat_group_id: room.id },
      select: { user_id: true, anonymous_name: true },
    })
    const taken = new Set(members.map((m) => m.anonymous_name))
    const handleOf = new Map(members.map((m) => [m.user_id, m.anonymous_name]))
    const free = HANDLES.filter((h) => !taken.has(h))
    for (let i = 0; i < Math.min(attendeeIds.length, HANDLES.length); i++) {
      const handle = handleOf.get(attendeeIds[i]) ?? free.shift()
      if (!handle) break
      await db.chat_group_members.upsert({
        where: { chat_group_id_user_id: { chat_group_id: room.id, user_id: attendeeIds[i] } },
        update: { status: "active" },
        create: { chat_group_id: room.id, user_id: attendeeIds[i], anonymous_name: handle },
      })
      const existing = await db.chat_messages.findFirst({
        where: { chat_group_id: room.id, user_id: attendeeIds[i], content: lines[i] },
      })
      if (!existing) {
        await db.chat_messages.create({
          data: { chat_group_id: room.id, user_id: attendeeIds[i], content: lines[i] },
        })
      }
    }
    /*
     * The last line carries a phone number on purpose. `lib/moderation
     * /contact-info.ts` exists to spot exactly that, and a moderation queue
     * with nothing in it cannot be tested.
     */
  }

  // ── curated events, so the claim funnel has something to claim ───────────
  /*
   * `curated_at IS NOT NULL` is the discriminator, and it has to be: a null
   * `organizer_org_id` means three different things, and offering a legacy row
   * for claiming would let a stranger claim a real organiser's event.
   */
  const CURATED = [
    { slug: "seeded-curated-open", title: "Indie Sundowner at Toit", claimed: false, dead: false,
      why: "Curated and unclaimed. The claim funnel's happy path." },
    { slug: "seeded-curated-dead", title: "Terrace Jazz at Bob's Bar", claimed: false, dead: true,
      why: "Ended with nobody in, and people were turned away — a wrong pin." },
    { slug: "seeded-curated-claimed", title: "Vinyl Night at The Permit Room", claimed: true, dead: false,
      why: "Already claimed. A second claim must be refused." },
  ]
  const curatedIds: Record<string, string> = {}
  for (const c of CURATED) {
    const start = hoursFromNow(c.dead ? -120 : 90)
    const ev = await db.events.upsert({
      where: { slug: c.slug },
      update: { deleted_at: null, organizer_id: users.admin },
      create: {
        slug: c.slug,
        title: c.title,
        description: `${c.title} at Bengaluru. Listed by Blendn from a public listing — see the source for details and tickets.`,
        start_time: start,
        end_time: new Date(start.getTime() + 4 * 3_600_000),
        timezone: CITY.bengaluru.tz,
        status: "published",
        visibility: "public",
        city: CITY.bengaluru.name,
        latitude: CITY.bengaluru.lat,
        longitude: CITY.bengaluru.lng,
        check_in_radius: 250,
        venue_name: c.title.split(" at ")[1] ?? null,
        organizer_id: users.admin,
        organizer_org_id: c.claimed ? orgs.events.id : null,
        curated_at: hoursFromNow(-400),
        claimed_at: c.claimed ? hoursFromNow(-40) : null,
        source_url: `https://in.bookmyshow.com/events/${c.slug}`,
      },
    })

    // Same reason as the main event loop above: without occurrences the
    // check-in route answers "Event has already ended" for a future event, and
    // a curated event that cannot be checked into is the one case where that
    // silence is indistinguishable from the wrong-pin signal curation exists
    // to measure.
    await syncOccurrences(ev.id, start, new Date(start.getTime() + 4 * 3_600_000), CITY.bengaluru.tz)

    curatedIds[c.slug] = ev.id
  }

  /*
   * Refusals on the dead one. No coordinates are stored -- only the shortfall,
   * which is what tells a wrong pin from a fence that is merely tight.
   */
  const deadId = curatedIds["seeded-curated-dead"]
  if (deadId) {
    for (let i = 0; i < 5; i++) {
      const userId = attendeeIds[i % attendeeIds.length]
      const existing = await db.check_in_refusals.findFirst({
        where: { event_id: deadId, user_id: userId, reason: "out_of_range" },
      })
      if (!existing) {
        await db.check_in_refusals.create({
          data: {
            event_id: deadId,
            user_id: userId,
            reason: "out_of_range",
            shortfall_metres: 90 + i * 25,
            accuracy_metres: 15,
          },
        })
      }
    }
  }

  // ── the four queues, in every state ──────────────────────────────────────
  const openId = curatedIds["seeded-curated-open"]
  const claimedId = curatedIds["seeded-curated-claimed"]

  const eventClaimSpecs = [
    { eventId: openId, email: "events@toit.in", status: "pending" as const,
      flags: ["email_matches_source"], note: "We run this every Sunday." },
    { eventId: openId, email: "bookings@in.bookmyshow.com", status: "pending" as const,
      flags: ["source_is_aggregator", "no_organisation_yet"], note: "Listing is ours." },
    { eventId: claimedId, email: "hello@permitroom.in", status: "approved" as const,
      flags: [], note: "Approved — this is what a handed-over event looks like." },
    { eventId: claimedId, email: "someone@else.com", status: "superseded" as const,
      flags: ["no_organisation_yet"], note: "Lost the race. Superseded, not declined." },
    { eventId: openId, email: "chancer@gmail.com", status: "declined" as const,
      flags: ["free_email_provider"], note: "Declined, with a reason." },
  ]
  for (const spec of eventClaimSpecs) {
    if (!spec.eventId) continue
    const existing = await db.event_claims.findFirst({
      where: { event_id: spec.eventId, contact_email: spec.email },
    })
    if (existing) continue
    /*
     * Exactly one claimant, because the database insists.
     *
     * `event_claims_one_claimant` is
     * `CHECK ((org_id IS NULL) <> (onboarding_id IS NULL))` -- a claim comes
     * either from an organisation that already exists, or from an onboarding
     * request filed by somebody with no account. Never both, and never
     * neither.
     *
     * This seed used to set `org_id` on the approved claim and leave *both*
     * columns null on the other four, which the constraint rejects. It never
     * failed locally because `prisma db push` does not create CHECK
     * constraints at all -- `schema.prisma` cannot express them, so they exist
     * only in migration SQL. Three of them were missing from every
     * `db push` database in this project, including the one this seed had
     * always been tested against. CI caught it the moment that lane switched
     * to `migrate deploy`.
     *
     * The fix mirrors the real funnel rather than working around the check:
     * `/claim/[eventId]` sends a claimant with no account through
     * `POST /api/onboarding/apply` first, then files the claim against the
     * request that returns. So the seed does the same.
     */
    let onboardingId: string | null = null
    if (spec.status !== "approved") {
      const existingRequest = await db.organiser_onboarding_requests.findFirst({
        where: { contact_email: spec.email },
        select: { id: true },
      })
      onboardingId =
        existingRequest?.id ??
        (
          await db.organiser_onboarding_requests.create({
            data: {
              kind: "company",
              display_name: spec.email.split("@")[1] ?? spec.email,
              legal_name: `${spec.email.split("@")[1] ?? spec.email} Pvt Ltd`,
              city: CITY.bengaluru.name,
              contact_name: "Seeded Claimant",
              contact_email: spec.email,
              requested_role: "organizer",
              // A free provider or an aggregator address is exactly the
              // needs_proof path — the tier the real gate assigns when the
              // domain proves nothing on its own.
              tier: "needs_proof",
              status: "pending",
              // `pending` is an address that was confirmed; without this the claim could never be handed over.
              email_verified_at: hoursFromNow(-50),
            },
            select: { id: true },
          })
        ).id
    }

    await db.event_claims.create({
      data: {
        event_id: spec.eventId,
        contact_email: spec.email,
        note: spec.note,
        status: spec.status,
        flags: spec.flags,
        org_id: spec.status === "approved" ? orgs.events.id : null,
        onboarding_id: onboardingId,
        reviewed_by: spec.status === "pending" ? null : users.admin,
        reviewed_at: spec.status === "pending" ? null : hoursFromNow(-20),
        decision_note: spec.status === "declined" ? "Personal address, no proof of connection." : null,
      },
    })
  }

  // Venue claim on the unclaimed venue, pending.
  const existingVenueClaim = await db.venue_claims.findFirst({
    where: { venue_id: unclaimed.id, org_id: orgs.venues.id },
  })
  if (!existingVenueClaim) {
    await db.venue_claims.create({
      data: { venue_id: unclaimed.id, org_id: orgs.venues.id, filed_by: users.venue, status: "pending" },
    })
  }

  // ── sponsors and a brand claim ───────────────────────────────────────────
  const brandName = "Blue Tokai"
  const ownBrand = await ensureOrgBrand(db, {
    name: brandName,
    orgId: orgs.brands.id,
    createdBy: users.admin,
    claimedAt: hoursFromNow(-300),
  })
  // An unclaimed brand, so the claim queue has a target.
  let unclaimedBrand = await findBrandByName(db, "Third Wave")
  if (!unclaimedBrand) {
    unclaimedBrand = await db.sponsors.create({
      data: { name: "Third Wave", name_key: normaliseSponsorName("Third Wave"), org_id: null, created_by: users.admin },
    })
  }
  // Filed by an organisation with no brand, as the product would let it be (SCRUM-465). Approved as a sponsor, so it
  // holds `may_sponsor` as approval sets it: that, with no brand yet, is what makes its members sponsors (SCRUM-1247).
  const claimantOrg = await db.organisations.update({ where: { id: (await upsertOrg(db, CLAIMANT_ORG)).id }, data: { may_sponsor: true } })
  await db.organisation_members.upsert({
    where: { org_id_user_id: { org_id: claimantOrg.id, user_id: users.claimant } },
    update: { role: "owner" },
    create: { org_id: claimantOrg.id, user_id: users.claimant, role: "owner", is_primary_contact: true },
  })
  await ensurePendingBrandClaim(db, { brandId: unclaimedBrand.id, orgId: claimantOrg.id, filedBy: users.claimant })

  // ── the shell's personas: several orgs, a suspended one ──────────────────
  const personaOrg = async (name: string, status: "verified" | "suspended") => {
    const org = await upsertOrg(db, name)
    return status === org.status
      ? org
      : db.organisations.update({
          where: { id: org.id },
          data: {
            status,
            suspension_reason: status === "suspended" ? "QA persona: a suspended organisation." : null,
          },
        })
  }
  const [older, newer, live, suspendedOrg, secondVenue, outsiderOrg] = await Promise.all([
    personaOrg(PERSONA_ORGS.older, "verified"),
    personaOrg(PERSONA_ORGS.newer, "verified"),
    personaOrg(PERSONA_ORGS.live, "verified"),
    personaOrg(PERSONA_ORGS.suspended, "suspended"),
    personaOrg(PERSONA_ORGS.secondVenue, "verified"),
    personaOrg(PERSONA_ORGS.outsider, "verified"),
  ])
  // created_at is set, not left to the clock: which membership is oldest is the
  // thing under test, and two upserts a millisecond apart would decide it.
  const PERSONA_MEMBERSHIPS = [
    { user: users.multiOrg, org: older.id, joined: hoursFromNow(-24 * 90) },
    { user: users.multiOrg, org: newer.id, joined: hoursFromNow(-24 * 10) },
    { user: users.partSuspended, org: live.id, joined: hoursFromNow(-24 * 60) },
    { user: users.partSuspended, org: suspendedOrg.id, joined: hoursFromNow(-24 * 120) },
    { user: users.onlySuspended, org: suspendedOrg.id, joined: hoursFromNow(-24 * 30) },
    { user: users.secondVenueOwner, org: secondVenue.id, joined: hoursFromNow(-24 * 45) },
    { user: users.outsider, org: outsiderOrg.id, joined: hoursFromNow(-24 * 20) },
  ]
  // The second venue owner's organisation has no venue: it is one approved as a venue owner that has not claimed one
  // yet, and the approved application is what makes its members venue owners until it does (SCRUM-1247).
  if (!(await db.organiser_onboarding_requests.findFirst({ where: { org_id: secondVenue.id, status: "approved" }, select: { id: true } }))) {
    await db.organiser_onboarding_requests.create({
      data: {
        org_id: secondVenue.id, display_name: PERSONA_ORGS.secondVenue, contact_name: "Kabir Shah", contact_email: "kabir.venue@blendn.app",
        requested_role: "venue_owner", status: "approved", reviewed_at: hoursFromNow(-24 * 46),
      },
    })
  }
  for (const m of PERSONA_MEMBERSHIPS) {
    await db.organisation_members.upsert({
      where: { org_id_user_id: { org_id: m.org, user_id: m.user } },
      update: { created_at: m.joined },
      create: { org_id: m.org, user_id: m.user, role: "owner", created_at: m.joined },
    })
  }

  // ── onboarding applications, both paths and every state ──────────────────
  /*
   * The automatic path and the manual one, side by side. A company-domain
   * address passes `canSubmitApplication` freely; a free provider must carry a
   * valid GSTIN or a website, and the queue is where a human reads the
   * difference.
   */
  const APPLICATIONS = [
    { email: "founder@thehummingtree.com", display: "The Humming Tree", contact: "Priya Rao",
      status: "pending" as const, tier: "domain" as const, website: null,
      why: "Automatic path — company domain, passes the gate with nothing else." },
    { email: "nights@gmail.com", display: "Basement Six", contact: "Dev Kumar",
      status: "pending" as const, tier: "needs_proof" as const, website: "https://basementsix.in",
      why: "Manual path — free provider, carried a website instead." },
    { email: "unverified@toit.in", display: "Toit Brewpub", contact: "Anita Shah",
      status: "email_pending" as const, tier: "domain" as const, website: null,
      why: "Sent a confirmation link and is waiting on it. Never reaches a reviewer." },
    { email: "approved@permitroom.in", display: "The Permit Room", contact: "Rahul Nayak",
      status: "approved" as const, tier: "domain" as const, website: null,
      why: "Approved. An org, a user and a membership should exist for it." },
    { email: "spam@gmail.com", display: "Definitely Real Events", contact: "A Person",
      status: "declined" as const, tier: "needs_proof" as const, website: null,
      why: "Declined, with a reason the applicant receives." },
  ]
  for (const a of APPLICATIONS) {
    const existing = await db.organiser_onboarding_requests.findFirst({
      where: { contact_email: a.email },
    })
    if (existing) continue
    await db.organiser_onboarding_requests.create({
      data: {
        kind: "company",
        display_name: a.display,
        legal_name: `${a.display} Pvt Ltd`,
        website: a.website,
        city: CITY.bengaluru.name,
        contact_name: a.contact,
        contact_email: a.email,
        requested_role: "organizer",
        tier: a.tier,
        status: a.status,
        email_verified_at: a.status === "email_pending" ? null : hoursFromNow(-50),
        reviewed_by: a.status === "approved" || a.status === "declined" ? users.admin : null,
        reviewed_at: a.status === "approved" || a.status === "declined" ? hoursFromNow(-30) : null,
        decline_reason: a.status === "declined" ? "No verifiable connection to the events listed." : null,
      },
    })
  }

  /*
   * ── the notification centre, which had no rows at all ───────────────────
   *
   * `notifications` is the bell in the Pulse's top bar and the permanent copy
   * that outlives every push — the row that sits outside all the controls
   * guarding `private_messages`, and the reason `storedBodyFor` redacts
   * content-bearing kinds at all.
   *
   * The seed never wrote one. `e2e/pseudonymity.spec.ts` asserts that no
   * stored notification carries a real name, and that passed locally only
   * because messages posted by hand during testing had left rows behind. On a
   * fresh database there were zero, and its own vacuity guard refused:
   * "the seed must have notifications, or this is vacuous". It was right — the
   * property was being asserted over an empty set.
   *
   * Bodies go through `storedBodyFor`, exactly as the push path does, so the
   * seeded world shows what the product actually stores rather than a
   * hand-written approximation of it — and only kinds it stores. Messages and
   * check-ins write no row (`NOT_IN_THE_BELL`), so none is seeded here; the
   * announcement is the content-bearing kind left to be redacted.
   */
  const notificationSpecs = [
    { kind: "friend_request" as const, title: "New friend request",
      body: "Someone wants to be friends. Open Blend'n to see who." },
    { kind: "event_update" as const, title: "Friday at Toit",
      body: "Event updated: start time" },
    { kind: "match" as const, title: "It's a match",
      body: "You and someone in the room both said yes." },
    { kind: "announcement" as const, title: "From the organizer",
      body: "Last orders in twenty minutes." },
  ]
  let _notificationsMade = 0
  for (const [i, spec] of notificationSpecs.entries()) {
    const userId = attendeeIds[i % attendeeIds.length]
    const existing = await db.notifications.findFirst({
      where: { user_id: userId, kind: spec.kind, title: spec.title },
      select: { id: true },
    })
    if (existing) continue
    await db.notifications.create({
      data: {
        user_id: userId,
        kind: spec.kind,
        title: spec.title,
        // Through the product's own redaction, not around it.
        body: storedBodyFor(spec.kind, spec.body),
        read_at: i % 2 === 0 ? null : hoursFromNow(-3),
      },
    })
    _notificationsMade++
  }

  // ── demand, so the Cities table has a row with no supply ─────────────────
  /*
   * Pune deliberately has demand and no events. `city_demand` is written on
   * every miss and read by nothing today — and the admin Cities table is built
   * by iterating events, so a city with demand and zero events cannot appear in
   * it at all (C12). This row is what makes that visible.
   */
  for (const [i, userId] of attendeeIds.entries()) {
    const city = i < 4 ? "Pune" : "Hyderabad"
    const existing = await db.city_demand.findFirst({ where: { user_id: userId, city_key: city.toLowerCase() } })
    if (existing) continue
    await db.city_demand.create({
      data: { user_id: userId, city, city_key: city.toLowerCase(), country: "India", opens: 3 + i },
    })
  }

  // ── a row on every admin screen the access matrix reads (step 18) ───────
  await seedMatrixMarkers(db, { admin: users.admin, attendees: attendeeIds, brandId: ownBrand.id })

  // ── retire the previous names ────────────────────────────────────────────
  if (APPLY) {
    const retired = await db.events.updateMany({
      where: { slug: { in: RETIRED_SLUGS }, deleted_at: null, ...realEventsWhere },
      data: { deleted_at: new Date(), updated_at: new Date() },
    })
    if (retired.count > 0) console.log(`Retired ${retired.count} event(s) under old QA names.`)
  }

  /* ---------------------------------------------------------------------- */

  console.log(`\n${"=".repeat(78)}`)
  console.log("PASTE INTO THE JIRA ENVIRONMENT TICKET")
  console.log(`${"=".repeat(78)}\n`)
  /*
   * Staging hosts, spelled out.
   *
   * The production pair is `dashboard.blendn.app` / `api.blendn.app` — the same
   * names without the prefix, which is one missing word away from pointing a
   * whole QA team at production. That already happened once, from this script's
   * output being pasted into a ticket.
   *
   * Not read from `DASHBOARD_HOST`: this runs with only `DATABASE_URL` set, so
   * the env lookup would resolve to nothing and print a blank line, which is a
   * worse failure than a wrong URL because nobody notices it.
   */
  console.log(`Dashboard: https://staging-dashboard.blendn.app`)
  console.log(`API:       https://staging-api.blendn.app`)
  console.log(`\n  NOT dashboard.blendn.app / api.blendn.app — those are production.\n`)
  for (const c of created) {
    console.log(`${c.role}`)
    console.log(`  email     ${c.email}`)
    console.log(`  org       ${c.org}`)
    console.log(`  ${c.note}\n`)
  }
  // The addresses, never the password: it is the SEED_PASSWORD you passed, and
  // printing it puts it in a scrollback and a CI log.
  console.log("Password: the SEED_PASSWORD this ran with (on staging, the Railway variable).")
  console.log(`\nVenues: ${circle.name} (circle), ${polygon.name} (polygon), ${unclaimed.name} (unclaimed)`)
  console.log(`Events: ${EVENTS.length} across ${Object.keys(CITY).length} cities`)
  console.log(`\nAttendees (mobile only, same password): ${ATTENDEES.map((a) => a.email).join(", ")}`)
  console.log(`  ${ATTENDEES.find((a) => a.age < 18)?.email} is under 18 — the age gate has something to refuse.`)
  /*
   * Counted from the database, not from what this run happened to insert.
   *
   * The first version printed the number of rows CREATED, so a second run --
   * which is the normal case, because the script is idempotent -- reported
   * zeros across the board and read as an empty world. A summary that says
   * nothing exists when everything does is worse than no summary.
   */
  const [
    rsvpTotal, checkInTotal, msgTotal, refusalTotal, claimTotal, appTotal, demandTotal,
  ] = await Promise.all([
    db.event_rsvps.count(),
    db.event_check_ins.count(),
    db.chat_messages.count(),
    db.check_in_refusals.count(),
    db.event_claims.count(),
    db.organiser_onboarding_requests.count(),
    db.city_demand.count(),
  ])

  console.log(`\nWorld (present, not merely created by this run):`)
  console.log(`  rsvps            ${rsvpTotal} — more than the check-ins, so no-show is a real number`)
  console.log(`  check-ins        ${checkInTotal} (one person is in two events — the only true repeat)`)
  console.log(`  chat             ${msgTotal} messages, one carries a phone number for the contact-info filter`)
  console.log(`  curated events   ${CURATED.length} (open / dead / claimed), ${refusalTotal} refusals on the dead one`)
  console.log(`  event claims     ${claimTotal} across pending, approved, declined, superseded`)
  console.log(`  applications     ${appTotal} across pending, email_pending, approved, declined`)
  console.log(`  demand           ${demandTotal} rows — Pune has demand and no events`)
  console.log(`  brands           Blue Tokai (claimed), Third Wave (claim filed by ${CLAIMANT_ORG})\n`)
  reportHotlinked(hotlinked)
}

async function upsertVenue(input: {
  slugName: string
  city: string
  lat: number
  lng: number
  ownerOrgId: string | null
  ownerId: string | null
  geofence: unknown
}) {
  const existing = await db.venues.findFirst({ where: { name: input.slugName } })
  const data = {
    name: input.slugName,
    city: input.city,
    address: `${input.slugName}, ${input.city}`,
    latitude: input.lat,
    longitude: input.lng,
    owner_org_id: input.ownerOrgId,
    owner_id: input.ownerId,
    /*
     * Kept across re-seeds while the same org owns it. A claim date that moved
     * to "now" on every run pushed every earlier event at the venue before the
     * claim, and the venue owner's screens emptied (SCRUM-500).
     */
    claimed_at: input.ownerOrgId
      ? existing?.owner_org_id === input.ownerOrgId && existing.claimed_at
        ? existing.claimed_at
        : new Date()
      : null,
    /*
     * Same reason, and one the static guard could not see: this object is built
     * outside the `db.venues.create()` call, so a scanner looking inside Prisma
     * call arguments walks straight past it. The runtime flag is what caught it.
     *
     * Omitting also happens to be right for the `update` branch below, where an
     * absent key means "leave the existing fence alone" rather than clear it —
     * which is what a re-runnable seed should do.
     */
    ...(input.geofence != null && { geofence: input.geofence as never }),
    venue_type: "banquet_hall" as never,
    capacity: 300,
    deleted_at: null,
  }
  return existing
    ? db.venues.update({ where: { id: existing.id }, data })
    : db.venues.create({ data })
}

main()
  .catch((error) => {
    console.error("FAILED:", error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
  // lib/db's pool too (built by lib/occurrences and others): left open, it held the process 5 minutes idle (SCRUM-1587).
  .finally(() => Promise.all([db.$disconnect(), closeDb()]))
