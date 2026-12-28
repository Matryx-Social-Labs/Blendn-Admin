// Relative imports: reachable from server.ts, and `build:server` compiles with
// plain tsc, which emits the @/ alias verbatim into the require().
import type { Prisma } from "@prisma/client"

import { ageFrom, minAgeRefusal } from "./age"
import { db } from "./db"
import { beat } from "./heartbeat"
import { logger } from "./logger"
import { performCheckouts, type CheckoutItem } from "./checkout"
import { realEventsWhere, venueDaysWhere } from "./event-kind"
import { resolveFence, fenceSelect } from "./geofence"
import { evaluatePresence, OCCURRENCE_GRACE_MINUTES, type PresenceState } from "./presence"
import { closeStrandedSessions } from "./presence-sessions"
import { sendBulkPushNotifications } from "./push-notifications"
import { hit } from "./rate-limit-store"
import { atTheVenue, takeoverSelect, venueTakeoverWhere } from "./venue-visibility"

/**
 * Close out people who have gone.
 *
 * Mirrors `lib/chat-lifecycle.ts` — same self-scheduling shape, same stop hook
 * in server.ts. A second scheduler would be a second thing to remember to start.
 *
 * The decision is not made here. `lib/presence.ts` decides, this applies. That
 * split is why every rule about noisy GPS is unit-testable without a database.
 */

export const SWEEP_INTERVAL_MS = 5 * 60 * 1000

/**
 * The share of one room the sweeper may close in a single pass.
 *
 * A venue whose wifi dies, or whose basement swallows GPS, produces a burst of
 * out-of-fence readings that look exactly like everyone leaving at once. Acting
 * on that would empty the room on the organiser's screen and read as an
 * evacuation.
 *
 * So past this share, the pass checks out **none of them** and holds them for
 * `DEPARTURE_HOLD_MS`. The trip is logged.
 *
 * 25% is a starting point, not a finding. Every trip is logged so the first
 * real event tells us the right number.
 */
export const MASS_CHECKOUT_THRESHOLD = 0.25

/**
 * How long a tripped guard holds the people it held: three passes.
 *
 * The hold is a time on each row (`departure_prompted_at`), so it survives a
 * restart, and it ends. Without an end the same people were counted again every
 * pass, the guard tripped again, and nobody left the count until the day was
 * over (SCRUM-1331). A phone that answers from inside in that time clears its
 * own mark and stays; whoever is still out when it runs out is checked out.
 */
export const DEPARTURE_HOLD_MS = 3 * SWEEP_INTERVAL_MS

/**
 * How many departures it takes before "a lot at once" means anything.
 *
 * The share alone made auto-checkout **unreachable in a small room**. One
 * person leaving a room of two is 100%; one of three is 33%; both trip a 25%
 * threshold. So at a book club, a supper club, or the first hour of anything,
 * nobody was ever closed out and occupancy only climbed -- and at the end of
 * every event, when everyone leaves at once, the guard trips by construction
 * and the room never empties.
 *
 * The guard is about a **venue-wide signal failure**: wifi dying, a basement
 * swallowing GPS, a burst of out-of-fence readings that look exactly like an
 * evacuation. That is a phenomenon of crowds, and it cannot be inferred from
 * one person leaving a room of three.
 *
 * So both must hold: a large share, and enough people for a share to be
 * evidence. Five is the smallest number where "they all went outside at the
 * same moment" is more likely to be the venue than the people.
 */
export const MASS_CHECKOUT_FLOOR = 5

/**
 * How many events one pass may sweep.
 *
 * The query was `findMany({ where: { status: "checked_in" } })` -- **every open
 * check-in on the platform**, with no `take` and no scope, each row dragging the
 * event's geofence JSON and the venue's, every five minutes, on the Socket.io
 * event loop. It cost nothing at one event and grows without limit.
 *
 * The bound is on **events**, not rows, and that is not arbitrary: the
 * mass-checkout guard reasons about the share of a room that is leaving, so a
 * half-fetched event would compute that share against a partial denominator and
 * either trip on nothing or fail to trip on everything. A room is swept whole or
 * not at all.
 *
 * Oldest open check-in first, so the backlog drains in order rather than the
 * same rooms being swept forever while others are never reached. A swept room
 * closes its rows and drops out of the ordering by itself.
 *
 * 200 events every five minutes is far above any real night and far below
 * unbounded, which is the only property that matters here.
 */
export const MAX_EVENTS_PER_SWEEP = 200

export interface SweepResult {
  examined: number
  checkedOut: number
  /** Events where the guard tripped this pass, and the departures it counted were held. */
  guarded: string[]
  /**
   * Sessions closed because their occurrence ended and no check-in row was left
   * for the sweep above to find (`closeStrandedSessions`). Only the events pass
   * runs it; a venue day's pass reports 0.
   */
  stranded: number
}

/**
 * Real events. Venue days have their own pass (`sweepVenueDays`) with its own
 * bound: every venue is live, so on a busy night there will be many more venue
 * days with someone in them than events, and sharing one oldest-first cap of
 * 200 would let them crowd the events out (F5).
 */
export async function sweepPresence(now: Date = new Date()): Promise<SweepResult> {
  const rooms = await sweepRooms(realEventsWhere, MAX_EVENTS_PER_SWEEP, now)
  /*
   * After the rooms, so the checkout path gets first claim on anyone still
   * checked in. Not kind-filtered: a venue day's session stranded past its
   * reset is the same defect, and one pass covers both kinds.
   */
  const stranded = await closeStrandedSessions(now)
  if (stranded > 0) logger.info("Presence sweep closed stranded sessions", { stranded })
  return { ...rooms, stranded }
}

/**
 * One pass over the rooms of one kind: departures by the fence, the day's end,
 * and the mass-checkout guard.
 */
async function sweepRooms(
  kind: Prisma.eventsWhereInput,
  cap: number,
  now: Date
): Promise<SweepResult> {
  const result: SweepResult = { examined: 0, checkedOut: 0, guarded: [], stranded: 0 }

  /*
   * Which rooms, before which rows. See MAX_EVENTS_PER_SWEEP.
   *
   * `groupBy` on an indexed predicate returns one row per event rather than one
   * per attendee, so choosing the batch costs a fraction of fetching it.
   */
  const busiest = await db.event_check_ins.groupBy({
    by: ["event_id"],
    // any-kind: `kind` is realEventsWhere or venueDaysWhere, chosen by the pass that calls this.
    where: { status: "checked_in", event: kind },
    // The room's size too: the guard's denominator, so the rows below can be the actionable few.
    _count: { _all: true },
    _min: { created_at: true },
    orderBy: { _min: { created_at: "asc" } },
    take: cap,
  })
  if (busiest.length === 0) return result

  if (busiest.length === cap) {
    // Not an error: the next pass picks up where this one stopped. Worth saying
    // out loud, because a permanently full batch means the sweeper is behind
    // and somebody is staying checked in longer than they should.
    logger.warn("Presence sweep hit its event cap", { cap, kind: kind.kind })
  }

  /*
   * Only the rows the sweeper can act on. It carries no ping, so
   * `evaluatePresence` closes nobody but those past their day's end plus
   * grace, and those out of the fence (`left_area_at`) -- everyone else is
   * `stay`, and was fetched, with the event's fence JSON, only to be counted.
   * The count is the groupBy's.
   */
  const roomSize = new Map(busiest.map((b) => [b.event_id, b._count._all]))
  const open = await db.event_check_ins.findMany({
    where: {
      status: "checked_in",
      event_id: { in: busiest.map((b) => b.event_id) },
      OR: [
        { left_area_at: { not: null } },
        { occurrence: { end_time: { lt: new Date(now.getTime() - OCCURRENCE_GRACE_MINUTES * 60_000) } } },
      ],
    },
    select: {
      id: true,
      event_id: true,
      user_id: true,
      kind: true,
      last_seen_at: true,
      left_area_at: true,
      departure_prompted_at: true,
      occurrence: { select: { end_time: true } },
      event: { select: { ...fenceSelect } },
    },
  })
  result.examined = [...roomSize.values()].reduce((sum, n) => sum + n, 0)
  if (open.length === 0) return result

  // Grouped so the guard can reason about a room rather than a person.
  const byEvent = new Map<string, typeof open>()
  for (const row of open) {
    byEvent.set(row.event_id, [...(byEvent.get(row.event_id) ?? []), row])
  }

  const pending: Record<"occurrence_ended" | "left_area", CheckoutItem[]> = { occurrence_ended: [], left_area: [] }
  for (const [eventId, rows] of byEvent) {
    /*
     * One resolver. This consulted the event's fence and the venue's and never
     * `legacyGeofence`, so a pre-column event -- coordinates and a radius, no
     * geofence JSON -- was enforced at the door and by nothing afterwards. It
     * fell through to the "no geometry" branch below, where only the day ending
     * can close anybody out.
     */
    const fence = resolveFence(rows[0].event)

    const decisions = rows.map((row) => {
      const state: PresenceState = {
        kind: row.kind,
        leftAreaAt: row.left_area_at,
        lastSeenAt: row.last_seen_at,
      }
      // The sweeper never has a ping — it runs between them. Its job is the
      // passage of time: the allowance running out after two outside readings,
      // a day ending. Silence alone, or after one outside reading, never causes
      // a mid-event checkout (`evaluatePresence`, SCRUM-1326).
      return {
        row,
        decision: fence
          ? evaluatePresence(state, null, fence, row.occurrence.end_time, now)
          : // No fence at all: the only thing that can close them out is the
            // day ending, which is handled below without geometry.
            ({
              action:
                now.getTime() > row.occurrence.end_time.getTime() + 60 * 60_000
                  ? ("auto_checkout" as const)
                  : ("stay" as const),
              reason: "occurrence_ended" as const,
            }),
      }
    })

    const toCheckOut = decisions.filter((d) => d.decision.action === "auto_checkout")

    /*
     * The guard. Deliberately does not apply to `occurrence_ended` — a finished
     * event emptying its room is expected, not a signal, and refusing to close
     * it would leave every attendee checked in for ever.
     *
     * Somebody already held is not counted again: a trip is about the people
     * who went since, and the held ones only wait for their hold to run out.
     */
    const departures = toCheckOut.filter((d) => d.decision.reason !== "occurrence_ended" && !d.row.departure_prompted_at)
    const tripped =
      departures.length >= MASS_CHECKOUT_FLOOR &&
      departures.length / (roomSize.get(eventId) ?? rows.length) > MASS_CHECKOUT_THRESHOLD
    if (tripped) {
      result.guarded.push(eventId)
      logger.warn("Presence sweep guarded: too many departures at once", {
        eventId,
        wouldCheckOut: departures.length,
        inRoom: roomSize.get(eventId) ?? rows.length,
        threshold: MASS_CHECKOUT_THRESHOLD,
        floor: MASS_CHECKOUT_FLOOR,
        hint: "venue signal loss looks identical to everyone leaving; count is unreliable",
      })
      // Not a row whose phone answered from inside since the read above: that ping cleared `left_area_at`.
      await db.$executeRaw`
        UPDATE event_check_ins SET departure_prompted_at = ${now}
         WHERE id = ANY(${departures.map((d) => d.row.id)}::uuid[]) AND status = 'checked_in' AND left_area_at IS NOT NULL`
        // One room's failed write must not stop the other rooms' pass. These are held now all the same; with no mark, if somebody comes back before the next pass and the rest are too few to trip, they go then: one pass after the trip, not three.
        .catch((error: unknown) =>
          logger.error("Presence guard's hold not written", { eventId, error: error instanceof Error ? error.message : String(error) })
        )
    }

    for (const { row, decision } of toCheckOut) {
      if (decision.reason === "occurrence_ended") {
        pending.occurrence_ended.push({ id: row.id, at: now })
        continue
      }
      // At the hold exactly they go; a pass that lands a millisecond short of it leaves them to the next one.
      const heldSince = row.departure_prompted_at ?? (tripped ? now : null)
      if (heldSince && now.getTime() - heldSince.getTime() < DEPARTURE_HOLD_MS) continue
      pending.left_area.push({ id: row.id, at: now })
    }
  }

  // Once for the pass, not once per person: the rows, the sessions and the telling are batched (`performCheckouts`).
  for (const reason of ["occurrence_ended", "left_area"] as const) {
    result.checkedOut += (await performCheckouts(pending[reason], reason)).length
  }

  if (result.checkedOut > 0 || result.guarded.length > 0) {
    logger.info("Presence sweep", { ...result, guarded: result.guarded.join(",") })
  }
  return result
}

/* -------------------------------------------------------------------------- */
/* Venue days                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * How many Go Live windows one pass may expire, oldest end first.
 *
 * Its own bound, apart from the rooms' (F5): expiries are one indexed read
 * (`event_check_ins_expires_at_idx`, partial on `expires_at IS NOT NULL`) and
 * one checkout each, and a backlog drains in order of who should have gone
 * first. 500 every five minutes is a hundred a minute.
 */
export const MAX_EXPIRIES_PER_SWEEP = 500

/** How many venue days with someone live one pass may check, for the fence and for an event starting. */
export const MAX_VENUE_DAYS_PER_SWEEP = 200

export interface VenueDaySweepResult {
  /** Go Live windows that ran out (`expired`). Never counted by the guard (D-20). */
  expired: number
  /** Sessions closed because a real event started at the venue (`ended`). */
  closedForEvents: number
  /** People told that event started. One push each. */
  pushed: number
  /** The fence-and-guard pass over venue days, as for events. */
  rooms: SweepResult
}

/**
 * The venue-day pass: windows that ran out, venues a real event just took
 * over, and then the same fence-and-guard pass events get.
 *
 * Expiries first, and outside the guard. The mass-checkout guard exists for a
 * venue whose signal dies (a burst of out-of-fence readings that looks like
 * everyone leaving at once); twenty people whose 20-minute windows end in the
 * same five minutes are a schedule, not a signal, and holding them in the room
 * would keep people visible past the window they chose — the one promise Go
 * Live makes (D-20). Out-of-fence bursts on a venue day still trip it, in
 * `sweepRooms`.
 */
export async function sweepVenueDays(now: Date = new Date()): Promise<VenueDaySweepResult> {
  // First, and its own catch: it keeps D-029 for every check-in, so a venue-day step that throws must not skip it.
  await forgetCheckInPoints(now).catch((error) =>
    logger.error("Forgetting check-in points failed", { error: error instanceof Error ? error.message : String(error) })
  )
  const expired = await expireWindows(now)
  const started = await closeForStartingEvents(now)
  const rooms = await sweepRooms(venueDaysWhere, MAX_VENUE_DAYS_PER_SWEEP, now)
  const result = { expired, ...started, rooms }
  if (expired > 0 || started.closedForEvents > 0 || rooms.checkedOut > 0 || rooms.guarded.length > 0) {
    logger.info("Venue-day sweep", {
      expired,
      closedForEvents: started.closedForEvents,
      pushed: started.pushed,
      checkedOut: rooms.checkedOut,
      guarded: rooms.guarded.join(","),
    })
  }
  return result
}

/**
 * Every Go Live whose window has ended, checked out as `expired` at the
 * instant it ended (PL-U04) — so dwell is what was chosen, not what the
 * sweeper's timing added. A window open at the venue's reset ended at the
 * reset: Go Live never sets one past it (D-4).
 */
export async function expireWindows(now: Date = new Date()): Promise<number> {
  const due = await db.event_check_ins.findMany({
    where: { status: "checked_in", expires_at: { lte: now } },
    // `event_check_ins_status_expires_at_idx`: starts at the open windows.
    orderBy: { expires_at: "asc" },
    take: MAX_EXPIRIES_PER_SWEEP,
    select: { id: true, expires_at: true },
  })
  if (due.length === MAX_EXPIRIES_PER_SWEEP) {
    logger.warn("Venue-day sweep hit its expiry cap", { cap: MAX_EXPIRIES_PER_SWEEP })
  }
  // Each at its own end (PL-U04); one batch.
  const done = await performCheckouts(due.map((row) => ({ id: row.id, at: row.expires_at! })), "expired")
  return done.length
}

/**
 * A real event has started at a venue: the people live there are closed out of
 * the venue's room (`ended`), and each is told once, by push, that the event
 * is on — "tap to check in".
 *
 * At the event's start, not an hour before. From an hour before, Go Live is
 * refused there with `EVENT_LIVE_HERE` (`venueTakeoverWhere`), so nobody new
 * joins; whoever is already live keeps the window they chose until the event
 * actually begins, and is then handed over to it. The push names the event
 * and the venue, never a person; the bell row is written for everybody and
 * the push goes only to devices whose owner allows it (`sendBulkPushNotifications`).
 * A private event takes nothing over (it is not `public`), so it closes
 * nothing and names itself to nobody. Somebody too young for the event's own
 * `min_age` keeps their session: Go Live was not refused to them either (D-3).
 *
 * One push per person because only the checkout that changed the row counts:
 * a second pass, or a second instance, finds them already out.
 */
async function closeForStartingEvents(now: Date): Promise<{ closedForEvents: number; pushed: number }> {
  /*
   * Only events on now at a venue where somebody is live: one bounded query,
   * not every event on the platform and a lookup each.
   */
  const starting = await db.events.findMany({
    where: {
      ...venueTakeoverWhere(now, { leadMinutes: 0 }),
      venue: { events: { some: { ...venueDaysWhere, check_ins: { some: { status: "checked_in" } } } } },
    },
    orderBy: { start_time: "asc" },
    take: MAX_VENUE_DAYS_PER_SWEEP,
    select: { ...takeoverSelect, min_age: true, venue: { select: { geofence: true } } },
  })
  if (starting.length === MAX_VENUE_DAYS_PER_SWEEP) {
    logger.warn("Venue-day sweep hit its event-start cap", { cap: MAX_VENUE_DAYS_PER_SWEEP })
  }

  let closedForEvents = 0
  let pushed = 0
  const handled = new Set<string>()
  for (const event of starting) {
    if (!event.venue_id || handled.has(event.venue_id)) continue
    // A link alone is not a takeover: confirmed, or the event's area at the venue (D-x3).
    if (!atTheVenue(event, event.venue?.geofence)) continue
    handled.add(event.venue_id)

    const live = await db.event_check_ins.findMany({
      where: { status: "checked_in", event: { ...venueDaysWhere, venue_id: event.venue_id } },
      take: MAX_CLOSED_PER_VENUE,
      select: { id: true, user: { select: { profile: { select: { age: true, date_of_birth: true } } } } },
    })
    // Not somebody the event's own age rule would turn away at its door
    // (D-3): their Go Live was allowed, and stays theirs.
    const eligible = live.filter((row) => !minAgeRefusal(ageFrom(row.user.profile), event.min_age))
    const told = (await performCheckouts(eligible.map((row) => ({ id: row.id, at: now })), "event_started")).map((r) => r.userId)
    closedForEvents += told.length
    if (told.length === 0) continue

    /*
     * Words nobody but us wrote. The event's title and the venue's name are
     * typed by organisers, and a takeover pushes to everybody live at a venue
     * — a stranger's lock screen is the last place for text a stranger chose
     * (D-x3). The event is in `data`, so the tap opens it. And once per person
     * per event per window: two replicas closing the same room, or a second
     * event at the venue, never ring anybody twice.
     */
    const fresh: string[] = []
    for (const userId of new Set(told)) {
      if ((await hit(`takeover-push:${event.id}:${userId}`, TAKEOVER_PUSH_WINDOW_MS)).count === 1) fresh.push(userId)
    }
    if (fresh.length === 0) continue
    await sendBulkPushNotifications({
      userIds: fresh,
      title: "Blend’n",
      body: TAKEOVER_PUSH_BODY,
      data: { type: "event_update", eventId: event.id },
    }).catch((error) =>
      logger.warn("Event-start push failed", { eventId: event.id, error: error instanceof Error ? error.message : String(error) })
    )
    pushed += fresh.length
  }
  return { closedForEvents, pushed }
}

/** The push when an event takes a venue over: fixed words, no organiser's text (D-x3). */
export const TAKEOVER_PUSH_BODY = "An event just started here — tap to check in"

/** One takeover push per person per event in this long. */
export const TAKEOVER_PUSH_WINDOW_MS = 6 * 60 * 60_000

/** How many people one pass closes at one venue when an event starts there. */
export const MAX_CLOSED_PER_VENUE = 500

/** How long after the night a check-in keeps where it was and the phone's details (D-029). */
export const CHECK_IN_POINT_DAYS = 3

/** Check-ins one pass forgets; a backlog drains over the five-minute passes. */
export const CHECK_IN_POINT_BATCH = 1000

/**
 * The `device_info` keys a check-in keeps after three days. None places or
 * identifies a person; everything else (the phone model, the app version,
 * anything a script added) goes.
 * - `gpsAccuracy`, `platform`: the geofence measurement (design lane, task 03)
 *   reads the accuracy per platform.
 * - `source`, `qaScale`: our own test-data markers, written only by the seed
 *   scripts (the request schema strips them from a phone's). `seed:qa-scale
 *   --remove` finds its rows by `qaScale`; the geofence measurement leaves
 *   seeded rows out by both.
 */
export const KEPT_DEVICE_INFO_KEYS = ["gpsAccuracy", "platform", "source", "qaScale"] as const

/**
 * Where somebody stood at a check-in, door or Go Live, and the phone's
 * details are kept three days after the night (check-out, else the window's
 * end, else the occurrence's end), then dropped (D-029). The row stays: it is
 * the attendance record.
 *
 * A check-in still holding its point is one this owes: the app always sends
 * one (`checkinSchema`), so the partial index `event_check_ins_point_idx`
 * (migration SQL) holds only the last few nights and a backlog, and a pass
 * never walks the rows it has already cleared. Rows that lost their point
 * before this (Go Live, under the old sweep) had their device details cut once
 * by migration `20261127050200_trim_device_info_without_point`.
 *
 * Locked `SKIP LOCKED`: a row a check-in is writing is left for the next pass,
 * and one re-written under the lock is re-checked, so a fresh point is never
 * wiped; nothing here waits on, or deadlocks with, the door or account deletion.
 *
 * Presence sessions store no point any more (nothing read one, SCRUM-1230);
 * the ones written before are nulled here whatever their age, through
 * `presence_sessions_point_idx`, which empties once and stays empty until the
 * columns are dropped. Returns the check-ins and sessions cleared.
 */
export async function forgetCheckInPoints(now: Date = new Date(), limit: number = CHECK_IN_POINT_BATCH): Promise<number> {
  const before = new Date(now.getTime() - CHECK_IN_POINT_DAYS * 24 * 3_600_000)
  // ponytail: a pass with nothing due walks every row still inside its three days (3,000 rows: 9 ms, EXPLAIN in
  // SCRUM-1230). If nights reach tens of thousands, add `c.created_at < before` so the index seeks past them.
  const forgotten = await db.$executeRaw`
    WITH old AS (
      SELECT c.id FROM event_check_ins c
        JOIN event_occurrences o ON o.id = c.occurrence_id
       WHERE (c.latitude IS NOT NULL OR c.longitude IS NOT NULL)
         AND COALESCE(c.check_out_time, c.expires_at, o.end_time) < ${before}
       ORDER BY c.created_at
       LIMIT ${limit}
       FOR NO KEY UPDATE OF c SKIP LOCKED
    )
    UPDATE event_check_ins c
       SET latitude = NULL, longitude = NULL,
           device_info = CASE WHEN jsonb_typeof(c.device_info) = 'object' THEN
             (SELECT jsonb_object_agg(key, value) FROM jsonb_each(c.device_info) WHERE key = ANY(${KEPT_DEVICE_INFO_KEYS}::text[]))
           END
      FROM old WHERE c.id = old.id
  `
  const sessions = await db.$executeRaw`
    UPDATE presence_sessions SET last_lat = NULL, last_lng = NULL, last_accuracy = NULL
     WHERE id = ANY(ARRAY(
       SELECT id FROM presence_sessions
        WHERE last_lat IS NOT NULL OR last_lng IS NOT NULL OR last_accuracy IS NOT NULL
        LIMIT ${limit}
        FOR NO KEY UPDATE SKIP LOCKED
     ))
  `
  if (forgotten === limit || sessions === limit) {
    logger.warn("Check-in points: a full batch, the rest next pass", { limit, checkIns: forgotten, sessions })
  }
  return forgotten + sessions
}

let timer: NodeJS.Timeout | null = null
let expiryTimer: NodeJS.Timeout | null = null

/** How often windows that ended are checked out, between the timers (`lib/live-timers.ts`). */
export const EXPIRY_INTERVAL_MS = 30_000

/**
 * Self-scheduling rather than `setInterval`, so a slow pass cannot overlap the
 * next one. Same reasoning as the chat lifecycle sweeper.
 *
 * Two loops. The five-minute one sweeps rooms: events, then venue days, each
 * in its own try so one failing never stops the other (F5). The thirty-second
 * one ends Go Live windows: each window schedules its own end, and this is
 * the backstop for the ones a restart or another replica lost — a window must
 * not outlive its end by five minutes (step 4 review).
 */
export function startPresenceSweeper(): void {
  if (timer) return
  const run = async () => {
    try {
      await sweepPresence()
      beat("presence", SWEEP_INTERVAL_MS)
    } catch (error) {
      // A sweep that throws must not take the process down or stop the loop.
      logger.error("Presence sweep failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    // Its own try: one pass failing must not stop the other (venue days, F5).
    try {
      await sweepVenueDays()
    } catch (error) {
      logger.error("Venue-day sweep failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      timer = setTimeout(run, SWEEP_INTERVAL_MS)
    }
  }
  const expire = async () => {
    try {
      await expireWindows()
      beat("go-live-expiry", EXPIRY_INTERVAL_MS)
    } catch (error) {
      logger.error("Go Live expiry pass failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      expiryTimer = setTimeout(expire, EXPIRY_INTERVAL_MS)
    }
  }
  timer = setTimeout(run, SWEEP_INTERVAL_MS)
  expiryTimer = setTimeout(expire, EXPIRY_INTERVAL_MS)
  beat("presence", SWEEP_INTERVAL_MS)
  beat("go-live-expiry", EXPIRY_INTERVAL_MS)
}

export function stopPresenceSweeper(): void {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  if (expiryTimer) {
    clearTimeout(expiryTimer)
    expiryTimer = null
  }
}
