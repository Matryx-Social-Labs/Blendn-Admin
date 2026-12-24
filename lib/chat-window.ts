import type { chat_group_status, event_kind, event_status, Prisma } from "@prisma/client"

/**
 * How long an event's chatroom stays open after the event ends.
 *
 * The window is deliberate product design, not leniency: instead of emailing a
 * survey nobody fills in, you catch people while they are still outside the
 * venue with an opinion. After it closes the room is archived and nobody can
 * post again.
 */
export const CHAT_WINDOW_HOURS = 24

/*
 * The room opens at doors (SCRUM-1026, owner decision 7, 2026-11-05).
 *
 * It used to open `PRE_EVENT_CHAT_HOURS` (24) before the start for people who
 * RSVP'd or saved the event, so for the last day the room and the Lobby were
 * two "before" spaces side by side. The Lobby is the only one now: it is open
 * from publish to doors, then read-only until the room closes, and the room's
 * floor is the start itself. Everything that read the old constant reads
 * `chatOpensAt`.
 */

export type ChatWindowState =
  | { open: true }
  | { open: false; reason: "archived" | "locked" | "window_closed" | "not_open_yet" | "hidden" }

/**
 * A venue day's room is for the people live in it now (F6, F7, D-4, D-5).
 *
 * An event's room outlives presence: membership is attendance, and the 24-hour
 * window exists for the people who have left (`mayWriteToRoom`). A venue day's
 * room does not. Going live at a venue is a time-boxed act — the daily reset is
 * the privacy control, and a window that lapsed is a person who is no longer
 * offering to be seen — so the room is entered, read and written only while
 * the caller's window is open.
 *
 * The window is on the membership: `chat_group_members.last_allowed_at` is the
 * moment the caller's Go Live ends. Go Live writes it, an in-fence ping during
 * "stay" moves it, and every checkout of a venue day (expiry, a switch, a
 * manual checkout, the event that takes the venue over) sets it to that
 * instant. It is compared with the clock rather than waited on, so access ends
 * at the second the window does, not when the sweeper next runs. Null means
 * never live through Go Live, which is no access — fail closed. For an event
 * room the column is not read at all.
 */
export const NOT_LIVE_MESSAGE = "You’re not live here any more. Go live at the venue to join today’s room."

export function liveInVenueDay(
  event: { kind: event_kind },
  membership: { last_allowed_at: Date | null } | null | undefined,
  now: Date = new Date()
): boolean {
  if (event.kind !== "venue_day") return true
  return membership?.last_allowed_at != null && membership.last_allowed_at > now
}

/**
 * The one rule for whether an event chatroom accepts writes.
 *
 * This exists because there were two write paths with two different gates, and
 * they had drifted:
 *
 *   events/[eventId]/chat            rejected anything not `active`
 *   chat/groups/[id]/messages        rejected only `locked`
 *
 * So the second path let anyone post to an *archived* room indefinitely — a
 * membership row from an event months ago was still a licence to write, because
 * nothing on that path ever looked at the calendar. Exactly the shape of the
 * `canManageEvent` / `canModerateChat` contradiction: one rule, two
 * implementations, silently disagreeing.
 *
 * Both paths now call this, so the rule cannot fork again.
 *
 * The time check is deliberately independent of the archive flag. Archiving is
 * a background job and jobs are late, get stuck, or have never run for a given
 * row; a room whose event ended three months ago must be closed on the strength
 * of its own end time whether or not anything got round to flagging it.
 */
/**
 * A draft event has no room (SCRUM-8), and neither has a deleted one
 * (SCRUM-303). The dashboard's delete sets `deleted_at` and leaves `status`
 * alone, and this lived as a draft check in three places — so a deleted
 * event's room stayed readable and writable to its members. One predicate,
 * used by the read rule and the write rule alike.
 *
 * `deleted_at` is required wherever it is taken, so a caller that forgets to
 * select it fails to compile rather than silently letting the room through.
 */
export function eventHidesRoom(event: { status?: string; deleted_at: Date | null }): boolean {
  return event.status === "draft" || event.deleted_at !== null
}

/**
 * How far before an event's start its doors open: check-in opens
 * (`CHECK_IN_LEAD_MINUTES` is this), the room opens, and the Lobby turns
 * read-only. One moment for all three, so nobody standing at the venue meets
 * a room that has not opened, and the Lobby hands over to the room rather than
 * running beside it.
 */
export const DOORS_LEAD_MINUTES = 90

/** When an event's doors open. */
export function doorsAt(event: { start_time: Date }): Date {
  return new Date(event.start_time.getTime() - DOORS_LEAD_MINUTES * 60 * 1000)
}

/** When an event's room opens: at doors. Null when the start is unknown (no floor). */
export function chatOpensAt(event: { start_time?: Date | null }): Date | null {
  return event.start_time ? doorsAt({ start_time: event.start_time }) : null
}

export function chatWindowState(
  event: { start_time?: Date | null; end_time: Date; status?: event_status; deleted_at: Date | null; kind: event_kind },
  group: { status: chat_group_status },
  now: Date = new Date()
): ChatWindowState {
  // `status` stays optional (a caller that does not select it behaves as it
  // did); `deleted_at` does not — see `eventHidesRoom`. Nor does `kind`: a
  // venue day's room closes at the reset, not a day later (D-5), and a caller
  // that forgot to ask would hold it open for 24 hours.
  if (eventHidesRoom(event)) return { open: false, reason: "hidden" }
  if (group.status === "locked") return { open: false, reason: "locked" }
  if (group.status === "archived") return { open: false, reason: "archived" }

  const closesAt = chatClosesAt(event)
  if (now >= closesAt) return { open: false, reason: "window_closed" }
  // A venue day has no feedback window and no pre-event room: the day is the room.
  if (event.kind === "venue_day") return { open: true }

  /*
   * The floor, and it is optional on purpose.
   *
   * `start_time` is newly read here, and several call sites select only
   * `end_time`. Treating a missing start as "no floor" keeps those callers
   * behaving exactly as they did rather than closing rooms they used to open --
   * a silent tightening is the worse failure, because it looks like the chat is
   * broken rather than like a rule.
   */
  const opensAt = chatOpensAt(event)
  if (opensAt && now < opensAt) return { open: false, reason: "not_open_yet" }

  return { open: true }
}

/** Message shown to a client that tried to post into a closed room. */
export function chatClosedMessage(
  reason: "archived" | "locked" | "window_closed" | "not_open_yet" | "hidden" | "not_live" | "check_in_required"
): string {
  if (reason === "not_live") return NOT_LIVE_MESSAGE
  if (reason === "check_in_required") return CHECK_IN_REQUIRED_MESSAGE
  if (reason === "hidden") return "This event is no longer available."
  // No one can lock a room today (SCRUM-893: organizers have no lock control), so the copy names nobody.
  if (reason === "locked") return "This chat is locked."
  // Says when, not just no. "Closed" for a room that has never opened reads as
  // a fault to somebody who may be in it (a host before doors).
  if (reason === "not_open_yet") return "The room opens when the doors open."
  return "This chat has closed. Event chats stay open for 24 hours after the event ends."
}

/** When a given event's chat closes — used by the sweeper and the dashboard. A venue day's at its reset (D-5). */
export function chatClosesAt(event: { end_time: Date; kind?: event_kind }): Date {
  if (event.kind === "venue_day") return event.end_time
  return new Date(event.end_time.getTime() + CHAT_WINDOW_HOURS * 60 * 60 * 1000)
}

/** Why a member cannot write. `null` from `mayWriteToRoom` means they can. */
export type WriteDenial =
  | { reason: "archived" | "locked" | "window_closed" | "not_open_yet" | "hidden" | "not_live" | "check_in_required" }
  | { reason: "muted" | "banned" | "left" }

/**
 * What a person who left a room hears when they try to use it.
 *
 * Says how back in, because leaving is the one removal that is theirs to undo.
 */
export const LEFT_ROOM_MESSAGE = "You left this room. Check in at the event again, or rejoin, to see it."

/**
 * Did this person leave the room themselves?
 *
 * `left` alone is not enough: the lifecycle sweeper and account deletion write
 * it too, and those rows keep their old behaviour. `left_at` is set only by
 * `POST /chat/groups/:id/leave`, and cleared by the next check-in or a rejoin.
 */
export function leftByChoice(membership: { status: string; left_at: Date | null }): boolean {
  return membership.status === "left" && membership.left_at !== null
}

/**
 * The one rule for whether a **member** may write to an event's room.
 *
 * ## The bug this exists to fix
 *
 * `chatWindowState` above says why the window exists: *"instead of emailing a
 * survey nobody fills in, you catch people while they are still **outside the
 * venue** with an opinion."*
 *
 * Check-out — manual or swept — set `chat_group_members.last_allowed_at = now`
 * (`lib/checkout.ts`), and both write paths refused anyone past that cutoff. So
 * the window designed to catch people *after they leave* was revoked *by them
 * leaving*. The 24-hour room had never worked for its stated purpose: the only
 * people who could post in it were the ones still standing at the venue.
 *
 * Worse during the event than after it. Auto-checkout fires at
 * `DEPARTURE_GRACE_MINUTES` (10) + `PROMPT_TIMEOUT_MINUTES` (10), so stepping
 * out for dinner, taking a call outside, or standing somewhere with bad GPS for
 * twenty minutes silenced you mid-conversation while the event was still on.
 *
 * ## Presence is not attendance
 *
 *   PRESENCE   are you here right now?   event_check_ins.status, left_area_at
 *              roster, grid, occupancy, the app's "Live now" rail
 *              volatile — flips on GPS, on a 20-minute absence, on a sweeper
 *
 *   ATTENDANCE were you ever here?       a check-in at the event happened
 *              who is in the room       (`check_in_time` set), or you run it
 *              permanent — kept by check-out and by the point's forgetting
 *
 * The room is safe because everyone in it **was at that venue** — a check-in
 * by GPS or by the host's door code — or is running the night
 * (`eventRoomAdmits`). That is attendance, and every door asks it
 * (`membership.admitted`): a member row alone is not, because an RSVP used to
 * write one from anywhere (D-064). Leaving does not unsee what you saw. The
 * write gate was wired to presence, which is the whole bug.
 *
 * So attendance is the test, and presence is never consulted here.
 * `last_allowed_at` is deliberately **not read**: it records a departure, and a
 * departure is not a forfeit.
 *
 * ## Why one function rather than a check in each route
 *
 * The comment on `chatWindowState` records what happened last time this rule
 * lived in two places — an archived room stayed writable for months because the
 * two paths had drifted. Same failure, same fix: one rule, both callers.
 *
 * The drive-by (check in for thirty seconds, then troll the room anonymously for
 * a day) is accepted rather than defended against here. It costs a physical trip
 * to the venue and a GPS-validated check-in, and moderation, mute, ban and report
 * all still apply. A dwell minimum would have silenced the person who came, found
 * it too loud and left after five minutes — the one opinion the feedback window
 * most wants.
 */
export function mayWriteToRoom(
  membership: { status: string; last_allowed_at: Date | null; admitted: boolean },
  event: { start_time?: Date | null; end_time: Date; status?: event_status; deleted_at: Date | null; kind: event_kind },
  group: { status: chat_group_status },
  now: Date = new Date()
): WriteDenial | null {
  if (membership.status === "banned") return { reason: "banned" }
  if (membership.status === "muted") return { reason: "muted" }
  // Before the window: after the reset nobody is live in yesterday's room, and
  // "go live to join today's" is the true remedy (see `liveInVenueDay`).
  if (!eventHidesRoom(event) && !liveInVenueDay(event, membership, now)) return { reason: "not_live" }

  const window = chatWindowState(event, group, now)
  if (!window.open) return { reason: window.reason }
  // A member row is not a check-in (`eventRoomAdmits`): the rows an RSVP wrote are refused until their person checks
  // in. After the window, so a closed room says it is closed: a check-in would not open it.
  if (!membership.admitted && event.kind !== "venue_day") return { reason: "check_in_required" }

  /*
   * After the window, so a member the sweeper released from an archived room
   * still hears "this chat has closed" — the true reason — and only somebody
   * who walked out of an open room hears that they left. `left` was never
   * refused here at all: a person who had left could go on posting.
   */
  if (membership.status === "left") return { reason: "left" }

  return null
}

/**
 * Why somebody may not read a room — its history, its member list, its feed.
 *
 * One rule for the socket join and every HTTP read (SCRUM-205). The socket
 * refused a banned member from the day it had a join check; the three GETs
 * checked only that *a* membership row existed, so a ban stopped somebody
 * posting and left them free to keep reading what their target said, by
 * reloading. Driven on staging: banned from the dashboard, then
 * `GET /chat/groups/:id/messages` with the banned person's token → 200.
 *
 * `left` stays readable. It is what every member of an archived room becomes,
 * and the event-chat route rejoins it on purpose. `muted` reads: a mute
 * silences, it does not banish (SCRUM-178). A draft event has no room
 * (SCRUM-8), and neither has a deleted one (SCRUM-303) — "hidden", so a caller
 * can answer 404 rather than confirm it. `deleted_at` is required so that no
 * caller can forget to select it; the socket filtered it and the HTTP reads
 * did not.
 */
/**
 * Why a banned person cannot read or post, in words that are true.
 *
 * The same untruth `mutedRefusal` fixed, on the other status: every send
 * route told an organiser-banned person it was "due to repeated policy
 * violations". `banned_by` is set when a person presses Ban.
 *
 * It is null on exactly one writer's rows: `applySuspension`, which bans every
 * room a suspended account was in. The pipeline mutes; it never bans. And a
 * suspended account is refused at sign-in before it reaches a room — so
 * whoever reads the null branch has been restored, and lifting a suspension
 * deliberately leaves the bans: the way back is checking in, which lifts a ban
 * nobody pressed (the check-in route's `humanBanned`). This said "after
 * repeated policy violations" — a verdict nobody made, hiding the one thing
 * that works (SCRUM-291).
 */
export function bannedRefusal(membership: { banned_by: string | null }): string {
  return membership.banned_by
    ? "The host has removed you from this room."
    : "Your account was restored, but you are not back in this room yet. Check in at the event to rejoin it."
}

/**
 * `not_live`: a venue day's member whose Go Live has ended (`liveInVenueDay`).
 * Its own answer rather than `not_member`, because the remedy is theirs —
 * go live again — and because a caller that let `not_member` fall through to
 * a join would put them straight back in.
 */
export type ReadDenial = "hidden" | "not_member" | "banned" | "not_live" | "check_in_required"

export function roomReadDenial(
  membership: { status: string; left_at: Date | null; last_allowed_at: Date | null; admitted: boolean } | null | undefined,
  event: { status: string; deleted_at: Date | null; kind: event_kind; end_time: Date },
  now: Date = new Date()
): ReadDenial | null {
  if (eventHidesRoom(event)) return "hidden"
  /*
   * Closed is gone (SCRUM-1026): a day after the event ends the room, its
   * Lobby and its posts' rooms close for users at once, and what they held is
   * kept server-side only, for 180 days (`lib/lobby-retention.ts`). It used to
   * stay readable to its members for ever. `end_time` is required so a caller
   * cannot forget the clock. A venue day's closes at its reset, which
   * `liveInVenueDay` below already answers as `not_live`.
   */
  if (event.kind !== "venue_day" && now >= chatClosesAt(event)) return "hidden"
  if (!membership) return "not_member"
  if (membership.status === "banned") return "banned"
  // A member row is not a check-in (`eventRoomAdmits`): the rows an RSVP wrote are refused until their person checks in.
  if (!membership.admitted && event.kind !== "venue_day") return "check_in_required"
  if (!liveInVenueDay(event, membership, now)) return "not_live"
  /*
   * Somebody who left by choice is not a member until they come back. `left_at`
   * is required in the type so no reader can forget to select it and quietly
   * keep serving the room to a person who walked out of it.
   */
  if (leftByChoice(membership)) return "not_member"
  return null
}

/* -------------------------------------------------------------------------- */
/* Who may be in the room at all                                               */
/* -------------------------------------------------------------------------- */

/**
 * The refusal for somebody an event's room does not admit, in the `reasonCode`
 * slot: `errorCode` stays `FORBIDDEN`, which installed builds already show as
 * "not in this room" (an unknown `errorCode` would read as a failed load).
 */
export const CHECK_IN_REQUIRED = "CHECK_IN_REQUIRED"
export const CHECK_IN_REQUIRED_MESSAGE = "Check in at the venue to open the room."

/**
 * Who an event's room is for (D-064, SCRUM-1545): the people who checked in at
 * that event, and the people running it (`eventPermissions().canOperate`:
 * the organizing org, the claimed venue's org, `app_admin`). Nobody else.
 *
 * It used to admit an RSVP or a saved event too, from doors to a day after the end.
 * On a public event that is anyone, anywhere: at the pilot a guest who had
 * tapped Going read and wrote the room three hours before reaching the venue.
 * Going or saved now opens the Lobby only.
 *
 * `checkedIn` is any check-in at the event that happened (`checkInCount`):
 * open or checked out, its point kept or forgotten, any night of a run.
 * Leaving does not unsee what you saw. A venue day's room has its own door,
 * Go Live (`liveInVenueDay`), and is not asked here.
 *
 * Asked at every door (`admittedTo` in lib/room-kind.ts), because a member row
 * is not enough: the rows an RSVP wrote before this rule are still there, and
 * each is refused until its person checks in.
 */
export function eventRoomAdmits(
  event: { kind: event_kind },
  entry: { checkedIn: boolean; operates: boolean }
): boolean {
  return event.kind === "venue_day" || entry.checkedIn || entry.operates
}

/**
 * The check-in `eventRoomAdmits` reads, as a `_count` on the room's `event`
 * select the door already runs. Prisma renders a relation count inside the
 * parent's own SELECT, so a checked-in guest's door costs no new statement.
 * `check_in_time` is set by the one check-in writer and kept by check-out and
 * by the day-3 forget sweep, which nulls the point only.
 */
export function checkInCount(userId: string) {
  return {
    _count: { select: { check_ins: { where: { user_id: userId, check_in_time: { not: null } } } } },
  } satisfies Prisma.eventsSelect
}

/** An event read with `checkInCount`: what a door hands `admittedTo`. Derived, so the two cannot drift. */
export type CheckInCounted = Prisma.eventsGetPayload<{ select: ReturnType<typeof checkInCount> }>

/**
 * The people an event's room admits by check-in (D-064), as a `User` filter:
 * a check-in that happened at the event whose room this is. For the room's
 * fan-outs, whose statement already reads its members: the announcement push
 * and its reach. A relation filter, so it is that statement's own subquery.
 * Hosts with no check-in are not in it: they run the night and read the
 * announcement in the room.
 */
export function checkedInAt(chatGroupId: string) {
  return {
    event_check_ins: { some: { check_in_time: { not: null }, event: { chat_group: { id: chatGroupId } } } },
  } satisfies Prisma.UserWhereInput
}
