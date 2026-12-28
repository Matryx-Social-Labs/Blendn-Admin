import { ticketTimesRefusal, type TimesRefusal } from "./ticket-times"
import { Prisma, type event_status } from "@prisma/client"
import { db } from "@/lib/db"
import { auditInTx } from "@/lib/audit-log"
import { fenceSelect, resolveFence } from "@/lib/geofence"
import { occurrencesForSpan } from "@/lib/occurrences"

/**
 * "Changed while you're going" (Flow 3 · 3.1): when the time, the venue or the
 * status of a published event moved under the people who had heard of it, and
 * what they were before, so the Scene can strike the old time through.
 *
 * Stored as `events.changed_at` and `events.changed_from`, written by the two
 * doors that can move these (the dashboard PATCH and the admin status
 * dropdown) through `updateEventTracked`. Which fields changed is
 * derived on read from `changed_from` and the row (`changedFieldsOf`), never
 * stored, so a time moved and put back reads as no change at all.
 */

export type ChangedField = "time" | "venue" | "cancelled"

/** What a change is read against. The columns `materialEventChanges` already compares, plus the status. */
export interface TrackedEvent {
  start_time: Date
  end_time: Date
  venue_name: string | null
  address: string | null
  status: event_status
}

/** The values before the first change still standing. A key is present only for a field that moved. */
// A type, not an interface: Prisma's JSON input needs the index signature only a type alias has.
export type ChangedFrom = {
  start_time?: string
  end_time?: string
  venue_name?: string | null
  address?: string | null
  cancelled?: true
}

/** What the API sends: camelCase, only the fields that moved. */
export interface ChangedFromResponse {
  startTime?: string
  endTime?: string
  venueName?: string | null
  address?: string | null
}

const sameText = (a: string | null | undefined, b: string | null | undefined) => (a ?? "") === (b ?? "")
const sameInstant = (iso: string, d: Date) => new Date(iso).getTime() === d.getTime()

/** `changed_from` as stored, trusting nothing: a value that is not this shape reads as none. */
export function parseChangedFrom(raw: unknown): ChangedFrom {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {}
  const r = raw as Record<string, unknown>
  const out: ChangedFrom = {}
  for (const key of ["start_time", "end_time"] as const) {
    const v = r[key]
    if (typeof v === "string" && Number.isFinite(new Date(v).getTime())) out[key] = v
  }
  for (const key of ["venue_name", "address"] as const) {
    const v = r[key]
    if (typeof v === "string" || v === null) out[key] = v
  }
  if (r.cancelled === true) out.cancelled = true
  return out
}

export interface ChangeWrite {
  changed_at: Date | null
  changed_from: ChangedFrom | null
}

/**
 * What to write after an edit, or `null` when the edit moved nothing worth
 * telling anyone and the row is to be left as it is.
 *
 * Only a published event records one — a draft has nobody going — and only into
 * published or cancelled: an event put back to a draft is hidden, not changed.
 * The first value of a field wins; a field put back to where it started drops
 * out; when nothing is left the columns clear.
 */
export function nextChange(
  prior: unknown,
  before: TrackedEvent,
  after: TrackedEvent,
  now: Date = new Date()
): ChangeWrite | null {
  if (before.status !== "published") return null
  if (after.status !== "published" && after.status !== "cancelled") return null

  const moved = {
    start_time: before.start_time.getTime() !== after.start_time.getTime(),
    end_time: before.end_time.getTime() !== after.end_time.getTime(),
    venue_name: !sameText(before.venue_name, after.venue_name),
    address: !sameText(before.address, after.address),
    cancelled: after.status === "cancelled",
  }
  if (!Object.values(moved).some(Boolean)) return null

  const from = parseChangedFrom(prior)
  if (moved.start_time && from.start_time === undefined) from.start_time = before.start_time.toISOString()
  if (moved.end_time && from.end_time === undefined) from.end_time = before.end_time.toISOString()
  if (moved.venue_name && !("venue_name" in from)) from.venue_name = before.venue_name
  if (moved.address && !("address" in from)) from.address = before.address
  if (moved.cancelled) from.cancelled = true

  // Put back to where it started: not a change any more.
  if (from.start_time !== undefined && sameInstant(from.start_time, after.start_time)) delete from.start_time
  if (from.end_time !== undefined && sameInstant(from.end_time, after.end_time)) delete from.end_time
  if ("venue_name" in from && sameText(from.venue_name, after.venue_name)) delete from.venue_name
  if ("address" in from && sameText(from.address, after.address)) delete from.address

  return Object.keys(from).length === 0
    ? { changed_at: null, changed_from: null }
    : { changed_at: now, changed_from: from }
}

/** The fields still standing, in the order the app lists them. Empty when none. */
export function changedFieldsOf(raw: unknown, current: TrackedEvent): ChangedField[] {
  const from = parseChangedFrom(raw)
  const fields: ChangedField[] = []
  const timeMoved =
    (from.start_time !== undefined && !sameInstant(from.start_time, current.start_time)) ||
    (from.end_time !== undefined && !sameInstant(from.end_time, current.end_time))
  if (timeMoved) fields.push("time")
  const venueMoved =
    ("venue_name" in from && !sameText(from.venue_name, current.venue_name)) ||
    ("address" in from && !sameText(from.address, current.address))
  if (venueMoved) fields.push("venue")
  if (from.cancelled && current.status === "cancelled") fields.push("cancelled")
  return fields
}

/**
 * The three response fields for an event row: when, which, and what it was.
 * All null or empty for an event that has not changed, which is almost all.
 */
export function changeForResponse(
  row: TrackedEvent & { changed_at: Date | null; changed_from: unknown }
): { changedAt: Date | null; changedFields: ChangedField[]; changedFrom: ChangedFromResponse | null } {
  const changedFields = row.changed_at ? changedFieldsOf(row.changed_from, row) : []
  if (changedFields.length === 0) return { changedAt: null, changedFields: [], changedFrom: null }

  const from = parseChangedFrom(row.changed_from)
  const changedFrom: ChangedFromResponse = {
    ...(from.start_time !== undefined && !sameInstant(from.start_time, row.start_time) && { startTime: from.start_time }),
    ...(from.end_time !== undefined && !sameInstant(from.end_time, row.end_time) && { endTime: from.end_time }),
    ...("venue_name" in from && !sameText(from.venue_name, row.venue_name) && { venueName: from.venue_name }),
    ...("address" in from && !sameText(from.address, row.address) && { address: from.address }),
  }
  return {
    changedAt: row.changed_at,
    changedFields,
    changedFrom: Object.keys(changedFrom).length > 0 ? changedFrom : null,
  }
}

/** The columns `changeForResponse` reads: spread into a list route's `select` so no row costs a query of its own. */
export const changeSelect = { changed_at: true, changed_from: true } as const

/**
 * The two fields a list row carries (`/me/rsvps`, `/users/:id/favorites`): the
 * values `GET /events/:id` sends, from the same `changeForResponse`, without
 * `changedFrom`, which a row has no room to strike through.
 */
export function changeSummaryForResponse(
  row: TrackedEvent & { changed_at: Date | null; changed_from: unknown }
): { changedAt: Date | null; changedFields: ChangedField[] } {
  const { changedAt, changedFields } = changeForResponse(row)
  return { changedAt, changedFields }
}

/**
 * `db.events.update`, plus the change record, in one transaction under a row
 * lock (`SELECT … FOR UPDATE`), and the row it returns carries the written
 * `changed_at` and `changed_from`.
 *
 * Every door that can move a published event's time, venue or status goes
 * through this. The edit and its record stand or fall together: a failing
 * record rolls the edit back, and a failing edit leaves no record.
 *
 * What the lock protects is the READ, and one case in particular: an edit that
 * arrives while a publish (or any other write to the row) is still open. The
 * record is judged against the row as it stood before the edit, and only a
 * published event records one. Without the lock the edit reads the row first,
 * still a draft, then waits at its UPDATE for the publish to commit, and
 * compares against a draft: no record, for an event that is now live
 * (`event-changed-scene.itest.ts`, "what the row lock protects").
 *
 * What it does NOT protect is two edits at once. Those were once feared to lose
 * each other's `changed_from`; they do not, lock or no lock, because the UPDATE
 * takes the row's own lock and returns the latest row, and the stale `before`
 * and the first-value-wins rule recompute the same union.
 */
/**
 * The event's status moved between the caller's read and its write: a cancel
 * landed while somebody saved an edit. Writing on would undo it.
 */
export class EventStatusMovedError extends Error {
  constructor(readonly now: string) {
    super(`This event is now ${now}: it changed while you were editing. Reload it and try again.`)
  }
}

/**
 * `fromStatus`: the status the caller read and decided on. Checked under the
 * row lock, so a status that moved since (a concurrent cancel) is refused with
 * `EventStatusMovedError` rather than written over.
 */
/** An edit that would leave the event starting at or after it ends: refused under the row lock, whatever raced it (SCRUM-1014). */
export class EventTimesOrderError extends Error {
  constructor() {
    super("The event must end after it starts.")
  }
}
export const EVENT_TIMES_ORDER_SENTENCE = "The event must end after it starts."

/** A ticketed event's times moved where they may not go (`ticketTimesRefusal`): refused under the row lock. */
export class EventTimesRefusedError extends Error {
  constructor(readonly refusal: TimesRefusal) {
    super(refusal.sentence)
  }
}

/** A delisted event's visibility, changed by somebody who is not an admin: refused under the row lock. The message is the editor's toast. */
export class EventDelistedError extends Error {
  constructor() {
    super("A moderator set this event to Unlisted, so its visibility can’t be changed. Contact support to ask for a review.")
  }
}

/** The two ways an edit would check out people who are in the room now (SCRUM-1329): the host's toast. */
export const LIVE_DAY_ENDED_SENTENCE = "People are checked in right now. Set an end time later than now."
export const LIVE_DAY_MOVED_SENTENCE = "People are checked in right now. The day they are at has to stay in the schedule."

/** An edit that would end, or take away, a day somebody is checked in to: refused under the row lock. */
export class EventLiveDayError extends Error {}

const MINUTE_MS = 60_000

/**
 * Whether the edited schedule checks out people who are inside, by the days
 * `syncOccurrences` will write after the commit. For every day with an open
 * check-in: the day has to be among them, and its end may not move earlier to
 * a time already past, because the sweeper closes everybody an hour after it.
 * An end that stays where it is, or moves later, is always allowed.
 */
async function liveDayRefusal(
  tx: Prisma.TransactionClient,
  next: { id: string; start_time: Date; end_time: Date; timezone: string },
  now: Date = new Date()
): Promise<string | null> {
  const occupied = await tx.event_occurrences.findMany({
    where: { event_id: next.id, check_ins: { some: { status: "checked_in" } } },
    select: { occurs_on: true, end_time: true },
  })
  const endOf = new Map(occurrencesForSpan(next.start_time, next.end_time, next.timezone).map((d) => [d.occursOn.getTime(), d.endTime]))
  for (const day of occupied) {
    const end = endOf.get(day.occurs_on.getTime())
    if (!end) return LIVE_DAY_MOVED_SENTENCE
    // The editor sends whole minutes, so a stored end with seconds comes back up to a minute earlier: not a move.
    const movedEarlier = day.end_time.getTime() - end.getTime() >= MINUTE_MS
    if (movedEarlier && end <= now) return LIVE_DAY_ENDED_SENTENCE
  }
  return null
}

/**
 * `relistBy`: the admin's user id, passed only by a caller that knows the
 * person is `app_admin`. Without it, a write that changes a delisted event's
 * visibility is refused with `EventDelistedError`; with it, a move back to
 * public lifts the delisting and is audited in the same transaction.
 */
export async function updateEventTracked(
  args: Prisma.eventsUpdateArgs,
  opts: { fromStatus?: string; relistBy?: string } = {}
) {
  const eventId = args.where.id
  if (!eventId) throw new Error("updateEventTracked needs the event's id")
  return db.$transaction(async (tx) => {
    // any-kind: the lock is on one row by id, whatever its kind; this guards a write, it selects nothing for a list.
    await tx.$queryRaw`SELECT id FROM events WHERE id = ${eventId}::uuid FOR UPDATE`
    const before = await tx.events.findUniqueOrThrow({
      where: { id: eventId },
      select: {
        start_time: true,
        end_time: true,
        venue_name: true,
        address: true,
        status: true,
        changed_from: true,
        visibility: true,
        delisted_at: true,
        timezone: true,
        ...fenceSelect,
      },
    })
    if (opts.fromStatus !== undefined && before.status !== opts.fromStatus) throw new EventStatusMovedError(before.status)
    const updated = await tx.events.update(args)
    if (updated.start_time.getTime() >= updated.end_time.getTime()) throw new EventTimesOrderError()
    // A moderator's delisting (SCRUM-1394): only an admin changes its visibility, and only a move back to public lifts it.
    const delistedMove = before.delisted_at !== null && updated.visibility !== before.visibility
    if (delistedMove && !opts.relistBy) throw new EventDelistedError()
    const relisted = delistedMove && updated.visibility === "public"
    if (relisted) {
      // `delisted_by` is @ignore'd (schema.prisma), so it is cleared here; `delisted_at` with the write below.
      await tx.$executeRaw`UPDATE events SET delisted_by = NULL WHERE id = ${updated.id}::uuid`
      await auditInTx(tx, { userId: opts.relistBy, action: "event.relist", resource: "event", resourceId: updated.id, details: { from: before.visibility } })
    }
    // Every writer through here: a sold event's times only move later, decided under the row lock (security review 7).
    const timesRefusal = await ticketTimesRefusal(tx, { id: updated.id, start_time: before.start_time, end_time: before.end_time }, updated)
    if (timesRefusal) throw new EventTimesRefusedError(timesRefusal)
    const startMoved = before.start_time.getTime() !== updated.start_time.getTime()
    const daysMoved = startMoved || before.end_time.getTime() !== updated.end_time.getTime() || before.timezone !== updated.timezone
    // Not a cancel: it ends everybody's check-in itself, and tells them (`cancelEventCheckIns`).
    const liveRefusal = daysMoved && updated.status !== "cancelled" ? await liveDayRefusal(tx, updated) : null
    if (liveRefusal) throw new EventLiveDayError(liveRefusal)
    // "Outside" was read against the old area: with a new one it is forgotten, and the next ping judges afresh.
    if (JSON.stringify(resolveFence(before)) !== JSON.stringify(resolveFence(updated))) {
      await tx.event_check_ins.updateMany({
        where: { event_id: eventId, status: "checked_in", left_area_at: { not: null } },
        data: { left_area_at: null, departure_prompted_at: null },
      })
    }
    const next = nextChange(before.changed_from, before, updated)
    /*
     * A reminder is claimed once, by `reminded_at IS NULL`
     * (`sendEventReminders`). An event whose start moved is a new night as far
     * as that claim goes: left set, a rescheduled event is never reminded at
     * its new time. Reset whatever the status, so a draft moved before it is
     * published again is reminded too. This is the one door that writes
     * `start_time` on an existing event.
     */
    if (!next && !startMoved && !relisted) return updated
    return tx.events.update({
      where: { id: eventId },
      data: {
        ...(next && { changed_at: next.changed_at, changed_from: next.changed_from ?? Prisma.DbNull }),
        ...(startMoved && { reminded_at: null }),
        ...(relisted && { delisted_at: null }),
      },
    })
  })
}
