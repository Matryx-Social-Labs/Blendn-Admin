import { logger } from "./logger"
/**
 * Push Notification Service using Expo Push Notifications
 * https://docs.expo.dev/push-notifications/sending-notifications/
 */

import { Expo, ExpoPushMessage } from "expo-server-sdk"
import { db } from "./db"
import { hit } from "./rate-limit-store"
import { isRoomMuted } from "./room-mute"
import { checkedInAt } from "./chat-window"
import { badgeCountsFor } from "./badge-count"
import { clip } from "./utils"
import { beganAsRequest } from "./conversation-identity"
import { quietHolds } from "./quiet-hours"

// Create a new Expo SDK client
const expo = new Expo()

// Types for notification payloads
export interface NotificationData {
  type: "private_message" | "group_message" | "event_checkin" | "event_update" | "event_cancelled" | "announcement" | "message_request" | "message_request_response" | "waitlist_promoted" | "match" | "reveal_request" | "reveal" | "board_request" | "board_request_accepted" | "board_match" | "board_host_post" | "friend_request" | "friend_accepted" | "rating_request" | "crew_invite" | "crew_here" | "blend" | "venue_offer" | "event_changed" | "report_actioned" | "board_post_removed" | "wave"
  conversationId?: string
  chatGroupId?: string
  eventId?: string
  senderId?: string
  requestId?: string
  [key: string]: string | undefined
}

interface SendNotificationOptions {
  userId: string
  title: string
  /** iOS's second line under the title (the Lobby's pushes put the event here). */
  subtitle?: string
  body: string
  data?: NotificationData
  badge?: number
  sound?: "default" | null
}

type SendBulkNotificationOptions = Omit<SendNotificationOptions, "userId"> & { userIds: string[] }

/**
 * Where a notification lands on the phone, decided by what it is rather than
 * by each caller.
 *
 * ## Channels
 *
 * Android files every notification under a channel the app created, and people
 * silence a channel in system settings. The app created one, `default`, at the
 * highest importance — and this file sent DMs, friend requests and matches on
 * `messages`, which did not exist, so Android put them in "Miscellaneous" at
 * normal importance while room chatter rode `default` as a heads-up. The
 * things that were about you were quieter than the things that were not.
 *
 * Four, because there are four things a person might want to silence
 * separately: people (`messages`), the room (`rooms`), events (`events`), and
 * venues' offers (`offers`, SCRUM-628: a promotion, never mixed in with
 * events). The app creates these; `default` is only for a payload with no
 * type. An install older than `offers` files an offer under "Miscellaneous",
 * as it did `messages` above.
 *
 * ## Replaced in place, or stacked
 *
 * `threadId` stacks a conversation's notifications together on iOS.
 * `collapseId` (iOS, and in-transit on Android) and `tag` (already on screen,
 * Android) *replace* the previous one — so a conversation is one notification
 * that updates, not a column of them. An event's changes collapse too, because
 * only its latest state is true. Announcements stack but never replace: "doors
 * moved to the side entrance" must survive "raffle at nine".
 */
export function deliveryFor(
  data?: NotificationData,
  channelSet?: number | null
): Pick<ExpoPushMessage, "channelId" | "threadId" | "collapseId" | "tag"> {
  if (!data) return { channelId: "default" }
  if ((channelSet ?? 0) >= CHANNEL_SET_FLOW9) return deliveryForFlow9(data)
  switch (data.type) {
    case "private_message":
      return replaced("messages", data.conversationId && `dm:${data.conversationId}`)
    case "group_message":
      return replaced("rooms", data.chatGroupId && `room:${data.chatGroupId}`)
    case "event_update":
    case "event_changed":
    // Same key as the update it supersedes: the room closed, and only that is true.
    case "event_cancelled":
      return replaced("events", data.eventId && `event:${data.eventId}`)
    // One per event, and a second could only ever say the same thing.
    case "rating_request":
      return replaced("events", data.eventId && `rate:${data.eventId}`)
    // A venue's offer (step 12): a promotion, so on its own channel, silenced
    // apart from events (SCRUM-628); and each its own line, since two offers
    // are two things to use.
    case "venue_offer":
      return { channelId: "offers" }
    case "announcement":
    case "waitlist_promoted":
      return data.eventId
        ? { channelId: "events", threadId: `event:${data.eventId}` }
        : { channelId: "events" }
    default:
      return { channelId: "messages" }
  }
}

/**
 * The channel set that also has `matches`, `crew` and `after-the-night` (Flow 9), as an
 * install says on `POST /notifications/token` (`channelSet`). A token without it
 * is a build that never created them, and a push naming one lands in
 * "Miscellaneous", so it keeps the mapping above exactly as it was.
 */
export const CHANNEL_SET_FLOW9 = 2

/**
 * Flow 9's mapping: every kind on one of the channels people see in the phone's
 * settings, which are also the rows of Settings > Notifications. `default` only
 * for a kind that is none of them.
 *
 * - `messages`  a DM, a message request
 * - `rooms`     a reply in a room
 * - `matches`   a match, a reveal, a friend request, a friend accepted, a board ask
 * - `crew`      a crew invite, "We're here", a Blend
 * - `events`    a change, a cancellation, an announcement, a place on the waitlist
 * - `after-the-night`  "How was it?"
 * - `offers`    a venue's offer
 * - `default`   a report you filed was acted on, your board post was taken down
 */
type Delivery = Pick<ExpoPushMessage, "channelId" | "threadId" | "collapseId" | "tag">

function deliveryForFlow9(data: NotificationData): Delivery {
  switch (data.type) {
    case "private_message":
      return replaced("messages", data.conversationId && `dm:${data.conversationId}`)
    case "message_request":
    case "message_request_response":
      return { channelId: "messages" }
    case "group_message":
      return replaced("rooms", data.chatGroupId && `room:${data.chatGroupId}`)
    case "match":
    case "reveal_request":
    case "reveal":
    case "friend_request":
    case "friend_accepted":
    case "board_request":
    case "board_request_accepted":
    case "board_match":
    case "wave":
      return { channelId: "matches" }
    // Only the host's latest note is true.
    case "board_host_post":
      return replaced("events", data.eventId && `lobby-host:${data.eventId}`)
    // One updating push per crew a night (owner 2026-11-14): the next arrival replaces the last. A plan is not an
    // arrival (`kind: "crew_plan"`, SCRUM-1098): it replaces nothing, and no arrival replaces it.
    case "crew_here":
      return data.kind === "crew_plan" ? { channelId: "crew" } : replaced("crew", data.crewId && `crew-here:${data.crewId}`)
    case "crew_invite":
    case "blend":
      return { channelId: "crew" }
    case "event_update":
    case "event_changed":
    // The room closed: replaces the update it supersedes, and only that is true.
    case "event_cancelled":
      return replaced("events", data.eventId && `event:${data.eventId}`)
    case "announcement":
    case "waitlist_promoted":
      return data.eventId
        ? { channelId: "events", threadId: `event:${data.eventId}` }
        : { channelId: "events" }
    case "rating_request":
      return replaced("after-the-night", data.eventId && `rate:${data.eventId}`)
    case "venue_offer":
      return { channelId: "offers" }
    default:
      return { channelId: "default" }
  }
}

/**
 * What a build that predates a kind is sent in its place. `event_changed` is an
 * `event_update` to it, which it opens on the event, and so is `event_cancelled`; every other new kind opens
 * nothing there and is sent as itself.
 *
 * A wave (SCRUM-1527) is a `group_message` to every build: no build knows `wave`, and that is the type every installed
 * build opens on the event's room (`chatGroupId`, `eventId`), keeps off the screen of somebody already reading the
 * room, and shows as a person's capsule. Its delivery is still its own (`deliveryFor(data)`), never the room's.
 */
function payloadFor(data: NotificationData | undefined, channelSet: number | null): NotificationData | undefined {
  if ((data?.type === "event_changed" || data?.type === "event_cancelled") && (channelSet ?? 0) < CHANNEL_SET_FLOW9) {
    return { ...data, type: "event_update" }
  }
  // `kind: "wave"` is how a build that knows waves tells one from a reply (installed builds read `kind` for crew and
  // Blend rooms only, so an event's room still opens).
  if (data?.type === "wave") return { ...data, type: "group_message", kind: "wave" }
  return data
}

/**
 * The header a build puts on every request to say which channel set it has
 * (`CHANNEL_SET_FLOW9`), the same number it posts with its push token. An
 * installed build sends none.
 */
export const CHANNEL_SET_HEADER = "x-channel-set"

/** The declared channel set, or `null` for no header or anything that is not a whole number above zero. */
export function declaredChannelSet(headers: Headers): number | null {
  const declared = Number(headers.get(CHANNEL_SET_HEADER))
  return Number.isInteger(declared) && declared > 0 ? declared : null
}

/**
 * A stored bell row as the reading build can open it (SCRUM-739). The push is
 * downgraded per device (`payloadFor`), and the row must be too, or a build
 * that does not know `event_changed` shows a row whose tap does nothing. Read
 * time, never write time: the row stays what happened, and a phone that has
 * updated reads it as `event_changed` from then on.
 */
export function bellRowFor<T extends { kind: string; data?: unknown; body?: string }>(row: T, channelSet: number | null): T {
  // A wave keeps its kind and opens its room (`payloadFor`); a build that does not know the kind titles the row with the
  // sentence, not with the event's name alone.
  if (row.kind === "wave") return { ...row, title: row.body, data: payloadFor(row.data as NotificationData, channelSet) }
  if ((row.kind !== "event_changed" && row.kind !== "event_cancelled") || (channelSet ?? 0) >= CHANNEL_SET_FLOW9) return row
  return { ...row, kind: "event_update", data: payloadFor(row.data as NotificationData, channelSet) }
}

function replaced(
  channelId: string,
  key: string | undefined
): Pick<ExpoPushMessage, "channelId" | "threadId" | "collapseId" | "tag"> {
  return key ? { channelId, threadId: key, collapseId: key, tag: key } : { channelId }
}

/**
 * Kinds the bell does not show.
 *
 * Messages have an inbox — the Banter list and the Room badge both count what
 * is unread — so a bell row per message was the same fact a second time, and
 * it buried what only the bell carries: a friend request, a cancelled event.
 * Every messaging product draws this line (Instagram's activity feed, LinkedIn's
 * notifications and Discord's inbox all leave DMs out).
 *
 * `event_checkin` is here for the rows written before its push was removed.
 * Nothing writes any of these any more; the feed filters on the list so the
 * rows already in the table disappear today rather than when retention reaches
 * them.
 */
export const NOT_IN_THE_BELL: NotificationData["type"][] = [
  "private_message",
  "group_message",
  "event_checkin",
  // The Lobby's opt-in alerts: the Lobby itself is where they are read, and no installed build knows the kinds.
  "board_match",
  "board_host_post",
]

/**
 * How long a burst stays quiet.
 *
 * A DM rings when the conversation goes from read to unread. While it stays
 * unread, it rings again at most once per window, with the count — so twenty
 * messages in a minute is one alert, and a conversation you have not opened
 * for ten minutes still reminds you it is there.
 */
export const DM_PUSH_WINDOW_MS = 5 * 60 * 1000

/** At most one "somebody replied to you" per room in this long. */
export const ROOM_REPLY_PUSH_WINDOW_MS = 3 * 60 * 1000

/**
 * True the first time a key is seen in its window.
 *
 * ponytail: the counters live in `rate-limit-store` — Redis when `REDIS_URL` is
 * set, this process otherwise. Without Redis a deploy or a second replica
 * forgets the window, and the cost of forgetting is one extra alert. Move this
 * to a table if that ever matters.
 */
async function firstInWindow(key: string, windowMs: number): Promise<boolean> {
  const { count } = await hit(key, windowMs)
  return count === 1
}

/**
 * Tokens belonging to people who have not turned notifications off.
 *
 * `profiles.push_enabled` is stored, returned by `GET /profiles/:userId`, and
 * rendered as a switch in the app's settings — and **nothing had ever read it
 * on the send path**. This function selected by `user_id` alone, so did its
 * bulk sibling, and so did every caller. Turning notifications off changed
 * exactly nothing: message notifications, message requests and check-in pings
 * all kept arriving.
 *
 * The filter belongs here rather than at each call site so that every existing
 * sender is covered by one change and no future one can forget.
 *
 * ## Why this excludes rather than includes
 *
 * The obvious spelling is `user: { profile: { push_enabled: true } }`, and it
 * is wrong: `User.profile` is optional (`profiles?` in the schema) and
 * `push_enabled` is `@default(true)`. An inclusive filter therefore drops
 * everyone who has no `profiles` row at all, silently turning a bug fix into a
 * wider outage. Excluding the explicit opt-out reproduces the column's own
 * default — a null profile does not match `push_enabled: false`, so it stays.
 */
const NOT_OPTED_OUT = {
  NOT: { user: { profile: { is: { push_enabled: false } } } },
} as const

/**
 * A venue's offer is a promotion: its push goes only to someone who said yes
 * (SCRUM-628). App Store guideline 4.5.4 allows a promotional push only with
 * an opt-in given in the app, so this one includes rather than excludes: no
 * profile, or no yes, is no push. The offer's bell line is written either way.
 */
const consentFor = (data?: NotificationData) =>
  data?.type === "venue_offer" ? { user: { profile: { is: { offer_push_consent_at: { not: null } } } } } : {}

/**
 * The per-kind switches under the master (`profiles.push_matches`, `push_crew`,
 * `push_night`; the `matches`, `crew` and `night` of `/me/notification-preferences`; Flow 9 · 9.6). They stop the push only: the bell row is written
 * before any of this runs. Excludes the explicit off for the same reason
 * `NOT_OPTED_OUT` does, so a person with no profile row keeps hearing.
 * Offers have their own consent (`consentFor`); a DM, a room reply, an event's
 * change and a report's outcome have no switch here — a room is muted, an event
 * is the point of the app, and a report's outcome is a safety message.
 */
const SWITCH_FOR_KIND: Partial<Record<NotificationData["type"], "push_matches" | "push_crew" | "push_night">> = {
  match: "push_matches",
  reveal_request: "push_matches",
  reveal: "push_matches",
  friend_request: "push_matches",
  friend_accepted: "push_matches",
  board_request: "push_matches",
  board_request_accepted: "push_matches",
  crew_invite: "push_crew",
  crew_here: "push_crew",
  blend: "push_crew",
  rating_request: "push_night",
}

const switchedOn = (data?: NotificationData) => {
  const column = data?.type ? SWITCH_FOR_KIND[data.type] : undefined
  return column ? { user: { NOT: { profile: { is: { [column]: false } } } } } : {}
}

/**
 * The Lobby's discovery alerts, per event (`board_alert_preferences`; owner
 * decision 4, 2026-11-05: opt-in per event, all off until turned on). These
 * include rather than exclude: no row, or the switch off, is no push. A Lobby
 * push without its event goes to nobody.
 *
 * An ask on your post and a yes to yours (`board_request`,
 * `board_request_accepted`) are not here: they are one person to another, and
 * are always sent, under the account's `push_matches` alone (owner,
 * 2026-11-06). That leaves the `replies` switch gating nothing; it is still
 * stored and returned for installed builds.
 */
const EVENT_SWITCH_FOR_KIND: Partial<Record<NotificationData["type"], "offers_match" | "host_posts">> = {
  board_match: "offers_match",
  board_host_post: "host_posts",
}

const eventSwitchOn = (data?: NotificationData) => {
  const column = data?.type ? EVENT_SWITCH_FOR_KIND[data.type] : undefined
  if (!column) return {}
  return { user: { board_alert_preferences: { some: { event_id: data?.eventId ?? "00000000-0000-0000-0000-000000000000", [column]: true } } } }
}

/** Every per-kind gate on a push's devices, ANDed: each names `user`, so spreading them would keep only the last. */
export const pushGates = (data?: NotificationData) => ({ AND: [consentFor(data), switchedOn(data), eventSwitchOn(data)] })

/** A device to push to, and which Android channels it has (`CHANNEL_SET_FLOW9`). */
interface PushTarget {
  token: string
  channelSet: number | null
  /** `ios` or `android`: a receipt error says which provider's credentials are wrong. */
  platform: string
}

async function getUserPushTokens(userId: string, data?: NotificationData): Promise<PushTarget[]> {
  const tokens = await db.push_tokens.findMany({
    where: { user_id: userId, ...NOT_OPTED_OUT, ...pushGates(data) },
    select: { token: true, channel_set: true, platform: true },
    orderBy: { updated_at: "desc" },
    take: 5, // Limit to 5 most recent tokens per user
  })

  return tokens.map((t) => ({ token: t.token, channelSet: t.channel_set, platform: t.platform }))
}

/**
 * Get push tokens for multiple users
 */
async function getBulkUserPushTokens(userIds: string[], data?: NotificationData): Promise<Map<string, PushTarget[]>> {
  const tokens = await db.push_tokens.findMany({
    where: {
      user_id: { in: userIds },
      // Same opt-out rule as the single-user path. This one matters more:
      // an announcement to a full room is the loudest sender in the product,
      // so a preference that works everywhere except here would look broken.
      ...NOT_OPTED_OUT,
      ...pushGates(data),
    },
    select: { user_id: true, token: true, channel_set: true, platform: true },
    orderBy: { updated_at: "desc" },
  })

  const tokenMap = new Map<string, PushTarget[]>()
  for (const token of tokens) {
    const existing = tokenMap.get(token.user_id) || []
    if (existing.length < 5) {
      // Limit to 5 tokens per user
      existing.push({ token: token.token, channelSet: token.channel_set, platform: token.platform })
      tokenMap.set(token.user_id, existing)
    }
  }

  return tokenMap
}

/**
 * Send a push notification to a single user (all their devices)
 */
/**
 * Record one line in the notifications centre.
 *
 * ## Before the token lookup, deliberately
 *
 * A push does not arrive for three reasons that have nothing to do with the
 * notification being real: the person turned notifications off in settings,
 * they have not registered a device yet, and their token expired. All three
 * return early from `sendPushNotification`. Writing the row after that point
 * would mean the centre only holds what already reached the phone — which is
 * the exact opposite of what a centre is for. It is where you look for what you
 * **missed**, and "my phone was off" is the case it has to cover.
 *
 * ## Never throws
 *
 * Callers are the `notify*` helpers, and every one of them is
 * fire-and-forget: the send is not allowed to fail the request that triggered
 * it. A failed insert is logged and swallowed for the same reason — nobody
 * should lose a check-in because the notifications table was busy.
 *
 * The `kind` cast is safe by construction and guarded by a test:
 * `NotificationData["type"]` and the `notification_kind` enum are the same
 * strings, and `__tests__/notifications.test.ts` fails if they diverge.
 */
/**
 * Kinds whose push body is a copy of something a person wrote, and a crew's,
 * whose push says who.
 *
 * The first three are the only ones that carry user content. Every other kind has a
 * fixed string for a body — "Someone you liked has liked you back." — and can be
 * stored verbatim without keeping anybody's words.
 */
const CONTENT_BEARING: ReadonlySet<string> = new Set([
  "private_message",
  "group_message",
  "announcement",
  "crew_here",
])

/** How an arrival ends for a crewmate not in yet: the push (`crewInBody`) and its line in the bell. */
export const HOLD_WHEN_THERE = " Hold to Blend’n when you get there."

/**
 * A crew's line in the bell says how many are in (`data.count`, one when it says
 * no number), or that somebody wants to go together; the push says who. New
 * words here need a migration for the lines already stored, as
 * 20261225120000_crew_bell_lines_say_how_many was.
 */
function crewLine(body: string, data?: NotificationData): string {
  if (data?.kind === "crew_plan") return "Someone in your crew wants to go together. Open the crew to see the night."
  const count = data?.count?.match(/^[1-9][0-9]{0,3}$/)?.[0] ?? "1"
  return `${count} of your crew ${count === "1" ? "is" : "are"} in.${body.endsWith(HOLD_WHEN_THERE) ? HOLD_WHEN_THERE : ""}`
}

/**
 * What the notifications table stores, as opposed to what the push carries.
 *
 * The push body is a preview, and it should be: it renders on a lock screen for
 * a few seconds and then it is gone. `notifications.body` is a different thing
 * — a permanent, unencrypted, unpruned row — and it was being handed the same
 * string. That made this table a durable second copy of every DM in the
 * product, sitting outside every access control that guards `private_messages`,
 * with no retention policy at all.
 *
 * The row does not need the words. Tapping it deep-links to the conversation,
 * where the real message lives behind the real gate. So the stored body says
 * what happened and the message stays in one place.
 *
 * Deliberately not applied to the push itself: changing what renders on a lock
 * screen is a product decision, and this is a storage bug.
 */
export function storedBodyFor(kind: string, body: string, data?: NotificationData): string {
  if (!CONTENT_BEARING.has(kind)) return body
  switch (kind) {
    case "private_message":
      return "Sent you a message"
    case "group_message":
      return "New message in the room"
    case "crew_here":
      return crewLine(body, data)
    default:
      return "Posted an announcement"
  }
}

type BellSocket = { to(rooms: string[]): { emit(event: "notification:new", payload: { kind: string }): void } }

/**
 * A bell row landed: tell the app, if it is open, so the badge moves now rather
 * than when the Pulse next comes into focus. The kind and nothing else — the
 * app reads the row through `GET /notifications`, like any other.
 *
 * The `globalThis` instance every emitter in `lib/socket-server.ts` reads
 * (see the note at its top), rather than an import that would pull socket.io
 * into every sender for one emit. No server attached means nobody to tell.
 */
function announceToBell(userIds: string[], kind: string): void {
  const io = (globalThis as { __blendnSocketIo?: BellSocket | null }).__blendnSocketIo
  if (!io || userIds.length === 0) return
  io.to(userIds.map((id) => `user:${id}`)).emit("notification:new", { kind })
}

async function recordNotification(
  userId: string,
  title: string,
  body: string,
  data?: NotificationData,
  heldUntil: Date | null = null
): Promise<string | null> {
  /*
   * No `data.type` means no row, rather than a row under a guessed kind.
   *
   * Everything routed through the `notify*` helpers sets it. A caller that does
   * not is sending something the centre has no category for, and inventing one
   * would put a mislabelled line in somebody's feed forever.
   */
  if (!data?.type) {
    logger.debug("Notification not recorded: no type on payload", { userId })
    return null
  }
  if (NOT_IN_THE_BELL.includes(data.type)) return null

  try {
    const row = await db.notifications.create({
      data: {
        user_id: userId,
        kind: data.type as never,
        title,
        body: storedBodyFor(data.type, body, data),
        data: data as object,
        held_until: heldUntil,
      },
      select: { id: true },
    })
    announceToBell([userId], data.type)
    return row.id
  } catch (error) {
    logger.warn("Failed to record notification", { userId, error: String(error) })
    return null
  }
}

/**
 * A bell row with no push: for a notice whose push a window spares (a second crew invite from the same inviter) but
 * which must still wait on the reader in the app. Never throws.
 */
export async function recordBellRow(userId: string, title: string, body: string, payload: NotificationData): Promise<void> {
  await recordNotification(userId, title, body, payload)
}

/**
 * The push payload, with the bell row's id (`data.notificationId`) when one was
 * written, so the app can open or mark that row from a banner. The stored `data`
 * never holds it: the row is not born yet when its payload is built.
 */
const withRowId = (data: NotificationData | undefined, id: string | null | undefined): NotificationData | undefined =>
  data && id ? { ...data, notificationId: id } : data

/**
 * The icon's number for these people, as `GET /notifications` serves it
 * (`lib/badge-count.ts`), so a push sets it while the app is closed. A badge
 * that cannot be counted is a push without one, never a push that is not sent.
 */
async function badgesFor(userIds: string[]): Promise<Map<string, number>> {
  try {
    return await badgeCountsFor(userIds)
  } catch (error) {
    logger.warn("Could not count the badge for a push", { error: error instanceof Error ? error.message : String(error) })
    return new Map()
  }
}

/**
 * Quiet hours (`lib/quiet-hours.ts`, SCRUM-1276): a push held at night writes its bell row with `held_until` and is
 * not sent; `releaseHeldNotifications` rings it at 09:00. A kind the bell does not show is dropped instead: it is read
 * in the Lobby.
 */
export async function sendPushNotification(options: SendNotificationOptions): Promise<boolean> {
  const { userId, title, body, data } = options
  const heldUntil = (await quietHolds([userId], data)).get(userId) ?? null
  if (heldUntil && data?.type && NOT_IN_THE_BELL.includes(data.type)) return false

  // First, and outside the try: the centre records what was *sent*, not what
  // was successfully delivered. See `recordNotification`.
  const notificationId = await recordNotification(userId, title, body, data, heldUntil)
  // Held only with its row in the bell: a row that could not be written is a push now, never a notification lost.
  if (heldUntil && notificationId) return false
  return pushToDevices(options, notificationId)
}

/** The push itself, with no bell row and no quiet hours: `sendPushNotification`'s second half, and the 09:00 release. */
async function pushToDevices(options: SendNotificationOptions, notificationId: string | null): Promise<boolean> {
  const { userId, title, subtitle, body, data, sound = "default" } = options
  try {
    const pushTokens = await getUserPushTokens(userId, data)

    if (pushTokens.length === 0) {
      logger.debug("No push tokens for user", { userId })
      return false
    }

    // After the bell row above, so the notification being sent is in the count.
    const badge = options.badge ?? (await badgesFor([userId])).get(userId)
    const messages: ExpoPushMessage[] = []

    for (const { token: pushToken, channelSet } of pushTokens) {
      // Check if it's a valid Expo push token
      if (!Expo.isExpoPushToken(pushToken)) {
        // isExpoPushToken is a type guard, so pushToken narrows to never here.
        logger.warn("Invalid Expo push token", {
          tokenPrefix: String(pushToken).slice(0, 12),
        })
        continue
      }

      messages.push({
        to: pushToken,
        sound,
        title,
        ...(subtitle && { subtitle }),
        body,
        data: withRowId(payloadFor(data, channelSet), notificationId) as Record<string, unknown>,
        badge,
        priority: "high",
        ...deliveryFor(data, channelSet),
      })
    }

    if (messages.length === 0) {
      return false
    }

    const { sent } = await sendChunks(messages, new Map(pushTokens.map((t) => [t.token, t.platform])))
    if (sent > 0) logger.debug("Push notification sent", { userId })
    return sent > 0
  } catch (error) {
    logger.error("Failed to send push notification", { error: error instanceof Error ? error.message : String(error) })
    return false
  }
}

/** Rows per insert: one statement for an announcement to a full event, bounded for a very large audience. */
export const BELL_INSERT_CHUNK = 5000

/**
 * One bell row per recipient, in chunks of `BELL_INSERT_CHUNK`, returning each
 * recipient's row id.
 *
 * A chunk that fails is logged and skipped; the chunks that succeeded keep their
 * rows (and their ids, so those recipients' pushes still carry
 * `notificationId`). One bad chunk must not take every bell row with it, and the
 * send does not wait on or fail with the bell: same rule as the single sender.
 */
async function recordBulk(
  userIds: readonly string[],
  title: string,
  body: string,
  payload: NotificationData,
  holds: ReadonlyMap<string, Date>
): Promise<Map<string, string>> {
  const rowIds = new Map<string, string>()
  const recorded: string[] = []
  for (let i = 0; i < userIds.length; i += BELL_INSERT_CHUNK) {
    const chunk = userIds.slice(i, i + BELL_INSERT_CHUNK)
    try {
      const rows = await db.notifications.createManyAndReturn({
        data: chunk.map((userId) => ({
          user_id: userId,
          kind: payload.type as never,
          title,
          body: storedBodyFor(payload.type, body, payload),
          data: payload as object,
          held_until: holds.get(userId) ?? null,
        })),
        select: { id: true, user_id: true },
      })
      for (const r of rows) rowIds.set(r.user_id, r.id)
      recorded.push(...chunk)
    } catch (error) {
      logger.warn("Failed to record a chunk of bulk notifications", {
        chunkStart: i,
        chunkSize: chunk.length,
        total: userIds.length,
        error: String(error),
      })
    }
  }
  if (recorded.length > 0) announceToBell(recorded, payload.type)
  return rowIds
}

/** Messages Expo accepted and refused, and recipients with no device the gates let through (none, or push off). */
export interface BulkPushResult {
  sent: number
  failed: number
  noDevice: number
}

/**
 * Send push notifications to multiple users
 */
export async function sendBulkPushNotifications(
  options: SendBulkNotificationOptions
): Promise<BulkPushResult> {
  const { userIds, title, subtitle, body, data, sound = "default" } = options

  /*
   * Every recipient gets a row, not just the ones with a device.
   *
   * `getBulkUserPushTokens` returns a map keyed only by users who have a token
   * *and* have not turned notifications off — so recording inside the loop
   * below would silently drop everybody else. An organiser's announcement is
   * precisely the thing somebody opens the bell to find, and "I had no device
   * registered that evening" is not a reason to have never been told.
   *
   * `createMany` rather than a create per user: an announcement to a full event
   * is one statement instead of several hundred round trips. Swallowed for the
   * same reason the single sender's is — a failed insert must not fail the
   * announcement.
   */
  // Quiet hours, one batch for everybody (`sendPushNotification`): held rows wait in the bell, held people get no push.
  const holds = await quietHolds(userIds, data)
  // Each recipient's own row id, for `data.notificationId` on their push.
  const rowIds =
    data?.type && !NOT_IN_THE_BELL.includes(data.type) && userIds.length > 0
      ? await recordBulk(userIds, title, body, data, holds)
      : new Map<string, string>()

  // Held only with a row in the bell (a failed chunk rings now, as `sendPushNotification`); a Lobby alert held is dropped.
  const inBell = !!data?.type && !NOT_IN_THE_BELL.includes(data.type)
  const ringing = userIds.filter((id) => !holds.has(id) || (inBell && !rowIds.has(id)))
  const tokenMap = ringing.length > 0 ? await getBulkUserPushTokens(ringing, data) : new Map<string, PushTarget[]>()
  // One count for everybody with a device, after their rows are in; never a query per person.
  const badges = options.badge === undefined && tokenMap.size > 0 ? await badgesFor([...tokenMap.keys()]) : new Map<string, number>()
  const messages: ExpoPushMessage[] = []

  const reached = new Set<string>()
  for (const [userId, pushTokens] of tokenMap) {
    for (const { token: pushToken, channelSet } of pushTokens) {
      if (Expo.isExpoPushToken(pushToken)) {
        reached.add(userId)
        const payload = payloadFor(data, channelSet)
        messages.push({
          to: pushToken,
          sound,
          title,
          ...(subtitle && { subtitle }),
          body,
          data: { ...withRowId(payload, rowIds.get(userId)), userId } as Record<string, unknown>,
          badge: options.badge ?? badges.get(userId),
          priority: "high",
          ...deliveryFor(data, channelSet),
        })
      }
    }
  }

  // People, not devices: no valid token the gates let through (none, push off, or malformed).
  const noDevice = new Set(ringing).size - reached.size
  if (messages.length === 0) {
    return { sent: 0, failed: 0, noDevice }
  }

  const platformOf = new Map([...tokenMap.values()].flat().map((t) => [t.token, t.platform]))
  const { sent, failed } = await sendChunks(messages, platformOf)
  logger.info("Bulk push notifications complete", { sent, failed, noDevice, held: holds.size })
  return { sent, failed, noDevice }
}

/**
 * The night's held pushes, at 09:00 on each recipient's clock (`held_until`, SCRUM-1276). Every due row is claimed in
 * one statement (`held_until` back to null), so a second pass or replica finds nothing to send twice. Per person, ONE
 * push: the newest held row still unread, as itself (its kind, title, body and `notificationId`, so installed builds
 * open it). Somebody who read them overnight gets none. Never held again, and through the same device gates as a
 * fresh send (`pushToDevices`).
 *
 * Passed over, but cleared all the same (lane advisor, 2026-11-26): a row about a conversation that closed overnight
 * (an unmatch, or a block, which closes it), so a blocked person's pseudonym never reaches the lock screen at 09:00;
 * and a row about an event that has already started, so a reminder never says "in about an hour" after the doors.
 *
 * At most once: the claim comes first, so a send that fails after it (Expo down, the process stopping) is not retried;
 * the row stays in the bell. A rule that cannot decide what is stale sends rather than drop.
 *
 * ponytail: one send per person, in turn, holding the loop's other steps behind it; fine for a launch cluster. Batch
 * by kind, or send in parallel, if a night's audience grows large.
 */
export async function releaseHeldNotifications(now = new Date()): Promise<{ released: number; pushed: number }> {
  const rows = await db.notifications.updateManyAndReturn({
    where: { held_until: { lte: now } },
    data: { held_until: null },
    select: { id: true, user_id: true, title: true, body: true, data: true, read_at: true, created_at: true },
  })
  // A row with no kind is nothing a build can open: cleared, never sent.
  const unread = rows.filter((r) => r.read_at === null && !!(r.data as NotificationData | null)?.type)
  const stale = await staleRows(unread.map((r) => r.data as NotificationData | null), now)
  const newest = new Map<string, (typeof rows)[number]>()
  for (const row of unread) {
    const data = row.data as NotificationData | null
    if (data?.conversationId && stale.conversations.has(data.conversationId)) continue
    if (data?.eventId && stale.events.has(data.eventId)) continue
    const kept = newest.get(row.user_id)
    if (!kept || row.created_at > kept.created_at) newest.set(row.user_id, row)
  }

  let pushed = 0
  for (const row of newest.values()) {
    const data = row.data as NotificationData
    if (await pushToDevices({ userId: row.user_id, title: row.title, body: row.body, data }, row.id)) pushed++
  }
  return { released: rows.length, pushed }
}

/** Conversations that closed and events that started, of those the held rows name: two reads at most. */
async function staleRows(data: Array<NotificationData | null>, now: Date): Promise<{ conversations: Set<string>; events: Set<string> }> {
  const conversationIds = [...new Set(data.flatMap((d) => (d?.conversationId ? [d.conversationId] : [])))]
  const eventIds = [...new Set(data.flatMap((d) => (d?.eventId ? [d.eventId] : [])))]
  const found = await Promise.all([
    conversationIds.length > 0
      ? db.private_conversations.findMany({ where: { id: { in: conversationIds }, closed_at: { not: null } }, select: { id: true } })
      : [],
    // any-kind: by the ids the held rows name; a venue day already under way is as stale as an event that began.
    eventIds.length > 0 ? db.events.findMany({ where: { id: { in: eventIds }, start_time: { lte: now } }, select: { id: true } }) : [],
  ]).catch((error: unknown) => {
    logger.warn("Held pushes: staleness unread; sending", { error: error instanceof Error ? error.message : String(error) })
    return null
  })
  if (!found) return { conversations: new Set(), events: new Set() }
  const [closed, started] = found
  return { conversations: new Set(closed.map((c) => c.id)), events: new Set(started.map((e) => e.id)) }
}

/**
 * Send in Expo's chunks of 100. A chunk that throws (a 5xx, a dropped socket)
 * is counted failed and the next chunk still goes: the single-user path once
 * let one throw drop every chunk after it. No retry here: expo-server-sdk
 * already retries a 429 twice. Every ok ticket is kept for its receipt.
 */
async function sendChunks(messages: ExpoPushMessage[], platformOf: ReadonlyMap<string, string>): Promise<Omit<BulkPushResult, "noDevice">> {
  let sent = 0
  let failed = 0
  for (const chunk of expo.chunkPushNotifications(messages)) {
    try {
      const tickets = await expo.sendPushNotificationsAsync(chunk)
      for (const [i, ticket] of tickets.entries()) {
        const to = chunk[i]?.to
        const token = typeof to === "string" ? to : null
        if (ticket.status === "ok") {
          sent++
          if (token) rememberTicket(ticket.id, token, platformOf.get(token) ?? "unknown")
          continue
        }
        failed++
        logger.warn("Push notification rejected", { reason: ticket.message, error: ticket.details?.error })
        if (ticket.details?.error === "DeviceNotRegistered" && token) await removeInvalidPushToken(token)
      }
    } catch (error) {
      logger.error("Failed to send push notification chunk", { error: error instanceof Error ? error.message : String(error) })
      failed += chunk.length
    }
  }
  return { sent, failed }
}

/** Expo says to wait about 15 minutes before asking for a ticket's receipt. */
export const PUSH_RECEIPT_DELAY_MS = 15 * 60_000
/** Expo keeps a receipt for a day; a ticket never answered by then is dropped. */
const RECEIPT_KEPT_MS = 24 * 60 * 60_000
const MAX_TICKETS = 50_000

interface SentTicket {
  token: string
  platform: string
  at: number
}

/**
 * Tickets waiting for their receipt, on `globalThis`: Next bundles its own copy
 * of `lib/`, so a module-level map would be one map for route handlers and
 * another for the loop that reads it (the note atop `lib/socket-server.ts`).
 * Insertion order is age, so the cap drops the oldest.
 * ponytail: in memory, lost on deploy (those receipts go unread); a table if that ever matters.
 */
const pendingTickets = (): Map<string, SentTicket> => {
  const g = globalThis as { __blendnPushTickets?: Map<string, SentTicket> }
  return (g.__blendnPushTickets ??= new Map())
}

function rememberTicket(id: string, token: string, platform: string): void {
  const pending = pendingTickets()
  const oldest = pending.size >= MAX_TICKETS ? pending.keys().next().value : undefined
  if (oldest !== undefined) pending.delete(oldest)
  pending.set(id, { token, platform, at: Date.now() })
}

/**
 * Read the receipts of tickets at least `PUSH_RECEIPT_DELAY_MS` old. The ticket
 * only says Expo took the message; the receipt says whether Apple or Google
 * did. `DeviceNotRegistered` deletes the token. Anything else (wrong FCM or
 * APNs credentials, which show up nowhere else, `MessageTooBig`) is one error
 * per code and platform per pass, to the log and to Sentry. A receipt not ready
 * yet, or a request that throws, leaves its tickets for the next pass.
 */
export async function checkPushReceipts(now = Date.now()): Promise<ReceiptPass> {
  const pending = pendingTickets()
  const due: string[] = []
  let expired = 0
  for (const [id, t] of pending) {
    if (now - t.at > RECEIPT_KEPT_MS) {
      pending.delete(id)
      expired++
    } else if (now - t.at >= PUSH_RECEIPT_DELAY_MS) due.push(id)
  }

  let checked = 0
  let removed = 0
  const errors = new Map<string, ReceiptError>()
  for (const ids of expo.chunkPushNotificationReceiptIds(due)) {
    let receipts: Awaited<ReturnType<typeof expo.getPushNotificationReceiptsAsync>>
    try {
      receipts = await expo.getPushNotificationReceiptsAsync(ids)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.error("Push receipt request failed", { tickets: ids.length, error: message })
      continue
    }
    // An id Expo leaves out is not ready yet: its ticket waits for the next pass.
    for (const [id, receipt] of Object.entries(receipts)) {
      const ticket = pending.get(id)
      pending.delete(id)
      if (!ticket) continue
      checked++
      if (receipt.status === "ok") continue
      const error = receipt.details?.error ?? "unknown"
      if (error === "DeviceNotRegistered") {
        removed += await removeInvalidPushToken(ticket.token, new Date(ticket.at))
        continue
      }
      const key = `${error}:${ticket.platform}`
      errors.set(key, { error, platform: ticket.platform, count: (errors.get(key)?.count ?? 0) + 1, message: receipt.message })
    }
  }

  reportReceiptErrors(errors.values())
  return { checked, removed, expired, pending: pending.size }
}

/** What one receipt pass did; logged every pass, so `checked: 0, pending: N` reads differently from nothing sent. */
export interface ReceiptPass {
  checked: number
  removed: number
  /** Tickets a day old with no receipt: dropped unread. */
  expired: number
  /** Tickets still waiting, in this process. */
  pending: number
}

interface ReceiptError {
  error: string
  platform: string
  count: number
  /** One receipt's own words, e.g. which FCM key Expo could not use. */
  message: string
}

/** One log line, and so one Sentry event, per code and platform: a bad FCM key and a bad APNs key are separate issues. */
function reportReceiptErrors(errors: Iterable<ReceiptError>): void {
  for (const { error, platform, count, message } of errors) {
    logger.error(`Push receipt errors: ${error} (${platform})`, { error, platform, count, message }, { push_error: error, platform })
  }
}

/** The app re-registers its token on every launch (`lib/push-token.ts`), so one untouched this long is a phone gone quiet. */
export const PUSH_TOKEN_IDLE_DAYS = 90

/** ponytail: no index on `updated_at`, a scan of `push_tokens` per pass; add one if the table grows large. */
export async function pruneIdlePushTokens(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - PUSH_TOKEN_IDLE_DAYS * 24 * 60 * 60_000)
  const { count } = await db.push_tokens.deleteMany({ where: { updated_at: { lt: before } } })
  return count
}

/**
 * Remove an invalid push token from the database
 */
async function removeInvalidPushToken(token: string, sentAt?: Date): Promise<number> {
  // Never an empty filter: `deleteMany({ where: { token: undefined } })` deletes every row.
  if (!token) return 0
  try {
    const { count } = await db.push_tokens.deleteMany({
      // A late receipt must not delete a row the app registered again after the send.
      where: sentAt ? { token, updated_at: { lte: sentAt } } : { token },
    })
    logger.debug("Removed invalid push token", { tokenPrefix: token.slice(0, 12), count })
    return count
  } catch (error) {
    logger.error("Failed to remove invalid push token", { error: error instanceof Error ? error.message : String(error) })
    return 0
  }
}

// ============================================
// Convenience functions for specific notifications
// ============================================

/**
 * The three moments in a match that happen while the app is closed.
 *
 * ## No name on any of them, not even a pseudonym
 *
 * A lock screen is not an authenticated surface. The design doc names Indian
 * venues and women in the room as the sensitive case, and shared or borrowed
 * phones are part of that same picture — a dating match visible to whoever
 * picks the phone up is a real-world safety problem, not a UX preference.
 *
 * Two lesser reasons that point the same way. A body carrying a name would have
 * to branch on reveal state to stay correct, pseudonym here and real name
 * there, and the branch that leaks is the one that ships. And a body with no
 * name cannot go stale: it is true before and after any reveal, so nothing has
 * to be rewritten when identity changes underneath it.
 *
 * The app shows everything on open. `conversationId` in `data` is what gets
 * them there in one tap.
 *
 * `notifyPrivateMessage` uses the *resolved* display name (see
 * `lib/conversation-identity.ts`), which is a pseudonym until both swap, and
 * carries nothing at all in a conversation that began as a request.
 */

/** A mutual like. Sent to the EARLIER liker only — see below. */
export async function notifyMatch(
  recipientId: string,
  conversationId: string,
  pseudonym: string
): Promise<boolean> {
  /*
   * "You and {pseudonym} both waved" (owner, approval 7 P-A, 2026-11-12). The
   * room pseudonym the conversation snapshotted and nothing else: never a real
   * name, a photo or an id, because a lock screen is not an authenticated
   * surface. The caller passes `pseudonyms[actor]` from `openIfMutual`.
   */
  return sendPushNotification({
    userId: recipientId,
    title: "You both waved",
    body: `You and ${pseudonym} both waved`,
    data: { type: "match", conversationId },
  })
}

/** A match tapped Swap names and the recipient has not. There is no decline to send back. */
export async function notifyRevealRequest(
  recipientId: string,
  conversationId: string
): Promise<boolean> {
  // No names on a lock screen: the swap has not happened yet (advisor Q5, 2026-11-20).
  return sendPushNotification({
    userId: recipientId,
    title: "A match wants to swap names",
    body: "A match tapped Swap names. Tap yours to see each other.",
    data: { type: "reveal_request", conversationId },
  })
}

/** Both sides have tapped Swap names: told to the one who tapped first. */
export async function notifyReveal(
  recipientId: string,
  conversationId: string
): Promise<boolean> {
  return sendPushNotification({
    userId: recipientId,
    title: "Names swapped",
    body: "You can now see each other’s first name and photo.",
    data: { type: "reveal", conversationId },
  })
}

/**
 * Somebody answered your board post and wants to come with you.
 *
 * Carries neither the pseudonym nor a word of what they wrote, which is
 * deliberate and matches `notifyMatch` rather than `notifyPrivateMessage`. A
 * board request is the one message in this product sent to somebody who has
 * not agreed to hear from the sender at all, and the whole of it renders on a
 * lock screen that other people can see. The finding this avoids is already in
 * the register: DM and group pushes carry verbatim text at 100 and 80
 * characters, in a product whose match copy was stripped of even a pseudonym
 * for exactly this reason.
 *
 * So the push says that something happened and the board says what.
 */
export async function notifyBoardRequest(
  recipientId: string,
  eventId: string,
  requestId: string
): Promise<boolean> {
  return sendPushNotification({
    userId: recipientId,
    title: "Someone answered your post",
    body: "Open the Lobby to see who is asking.",
    data: { type: "board_request", eventId, requestId },
  })
}

/**
 * A moderator, or the automatic check, took your board post down (SV9).
 *
 * Says that, and nothing of what the post said or why: the board is anonymous
 * and a lock screen is not an authenticated surface, so the push carries no
 * words of the post (`notifyBoardRequest` follows the same rule). The app
 * shows the rest on open, from `GET /events/:eventId/board`'s `takenDown`.
 */
export async function notifyBoardPostRemoved(
  authorId: string,
  eventId: string,
  postId: string
): Promise<boolean> {
  return sendPushNotification({
    userId: authorId,
    title: "Your Lobby post was taken down",
    body: "It didn’t meet the Lobby’s rules. Open the Lobby to see where things stand.",
    data: { type: "board_post_removed", eventId, postId },
  })
}

/** They said yes. There is a conversation now, and no decline to send back. Always sent (under `push_matches`); `eventId` is for the tap. */
export async function notifyBoardRequestAccepted(
  recipientId: string,
  conversationId: string,
  eventId: string
): Promise<boolean> {
  return sendPushNotification({
    userId: recipientId,
    title: "Your ask was accepted",
    body: "You can message them now.",
    data: { type: "board_request_accepted", conversationId, eventId },
  })
}

/** At most one "someone offers what you're looking for" per person per event in this long. */
export const LOBBY_MATCH_PUSH_WINDOW_MS = 30 * 60 * 1000

/** What a Lobby match push names the thing by: the offer's sub-kind. */
const MATCH_WORDS = { ride: "a ride", spots: "spots", ticket: "a spare ticket" } as const

/**
 * Somebody offers what you are looking for in this event's Lobby (opt-in per
 * event, `offers_match`). "Lobby" as the title, the event on its own line, and
 * no pseudonym or words of the post: a lock screen is not an authenticated
 * surface (`notifyBoardRequest` follows the same rule). Opens the post.
 */
export async function notifyLobbyMatch(
  recipientIds: string[],
  event: { id: string; title: string },
  postId: string,
  subKind: keyof typeof MATCH_WORDS
): Promise<BulkPushResult> {
  // At most one per person per event per window: an offerer posting ten offers is one push, not ten (security review).
  const first = await Promise.all(recipientIds.map((id) => firstInWindow(`lobby-match:${event.id}:${id}`, LOBBY_MATCH_PUSH_WINDOW_MS)))
  const userIds = recipientIds.filter((_, i) => first[i])
  if (userIds.length === 0) return { sent: 0, failed: 0, noDevice: 0 }
  return sendBulkPushNotifications({
    userIds,
    title: "Lobby",
    subtitle: clip(event.title, 60),
    body: `Someone is offering ${MATCH_WORDS[subKind]}. You’re looking for one.`,
    data: { type: "board_match", eventId: event.id, postId },
  })
}

/**
 * The host's pinned post went up or changed (opt-in per event, `host_posts`).
 * The note is the host speaking, as an announcement is, so the push carries it.
 */
export async function notifyLobbyHostPost(
  recipientIds: string[],
  event: { id: string; title: string },
  hostPostId: string,
  body: string
): Promise<BulkPushResult> {
  if (recipientIds.length === 0) return { sent: 0, failed: 0, noDevice: 0 }
  return sendBulkPushNotifications({
    userIds: recipientIds,
    title: "Lobby",
    subtitle: clip(event.title, 60),
    body: clip(body, 120),
    data: { type: "board_host_post", eventId: event.id, hostPostId },
  })
}

/**
 * A DM, once per burst.
 *
 * `unread` is how many of the sender's messages in this conversation the
 * recipient has not read, **this one included** — the caller counts it with
 * `VISIBLE_DM`, because a hidden message is never marked read and would
 * otherwise keep every conversation it is in permanently "unread".
 *
 * One unread means the conversation just went from read to unread, and that
 * always rings: reading resets it, with no hook to forget. More than one is a
 * burst, and it rings only when the window has passed, saying how many. Every
 * push carries the conversation's `collapseId`, so the lock screen shows one
 * notification for it, updated, rather than a column.
 *
 * The body is still the message on the first alert, except in a conversation
 * that began as a message request (`beganAsRequest`): that
 * one shows real names for good, so its push is "New message" with neither the
 * name nor the words (launch gate 7, SCRUM-1266). A match keeps the name its
 * caller resolved, which is a pseudonym until both swap.
 *
 * ponytail: two sends committing within the same few milliseconds can each
 * count one unread and both ring; they share a `collapseId`, so the phone shows
 * one. A short dedupe key on the first alert closes it if it is ever seen.
 */
export async function notifyPrivateMessage(dm: {
  recipientId: string
  senderName: string
  preview: string
  conversationId: string
  unread: number
  /** The conversation's origin, read here so no caller can decide the name and words onto a lock screen. */
  conversation: Parameters<typeof beganAsRequest>[0]
}): Promise<boolean> {
  const fresh = await firstInWindow(`push:dm:${dm.conversationId}:${dm.recipientId}`, DM_PUSH_WINDOW_MS)
  if (dm.unread > 1 && !fresh) return false

  const named = !beganAsRequest(dm.conversation)
  const body = dm.unread > 1 ? `${dm.unread} new messages` : named ? clip(dm.preview, 100) : "Open Blend’n to read it"
  return sendPushNotification({
    userId: dm.recipientId,
    title: named ? dm.senderName : "New message",
    body,
    data: { type: "private_message", conversationId: dm.conversationId },
  })
}

/**
 * Somebody replied to you in a room. The only room message that pushes.
 *
 * A room is a few hundred strangers, and it pushed every message to all of
 * them — members who had gone home included, because membership is attendance
 * and lasts the whole window. Large group products default to "replies and
 * mentions only" for exactly this reason (Discord's large servers, Slack's
 * channels). A reply is the one message that is about you.
 *
 * At most one per room per window: a thread that turns into a conversation
 * would otherwise be a DM burst with none of the DM's throttle.
 *
 * `senderHandle` is what the payload carries as `senderId`: the sender's handle
 * in this event's room (SCRUM-371). A real id here was the room's
 * pseudonym-to-person map arriving by push.
 */
export async function notifyRoomReply(reply: {
  recipientId: string
  senderName: string
  groupName: string
  preview: string
  chatGroupId: string
  senderHandle: string
  /**
   * The room's kind — `event` (a venue day's room is one too), `crew`,
   * `blend` or `board_post` — and its crew or Blend, so the tap opens the
   * right screen. Ids of rooms the recipient is in; never a person's.
   */
  room: { kind: string; crewId?: string | null; blendId?: string | null }
}): Promise<boolean> {
  const fresh = await firstInWindow(
    `push:room-reply:${reply.chatGroupId}:${reply.recipientId}`,
    ROOM_REPLY_PUSH_WINDOW_MS
  )
  if (!fresh) return false

  return sendPushNotification({
    userId: reply.recipientId,
    title: reply.groupName,
    body: `${reply.senderName} replied: ${clip(reply.preview, 80)}`,
    data: {
      type: "group_message",
      chatGroupId: reply.chatGroupId,
      senderId: reply.senderHandle,
      kind: reply.room.kind,
      ...(reply.room.crewId && { crewId: reply.room.crewId }),
      ...(reply.room.blendId && { blendId: reply.room.blendId }),
    },
  })
}

/**
 * Send announcement notification to all active members of a chat group
 */
export async function notifyAnnouncement(
  chatGroupId: string,
  eventTitle: string,
  announcementText: string,
  eventId: string,
  senderId: string
): Promise<BulkPushResult> {
  const members = await db.chat_group_members.findMany({
    // Checked in at the event (D-064): the member rows an RSVP wrote before are not the room. Reach counts the same
    // people (`roomAudience`).
    where: { chat_group_id: chatGroupId, status: "active", user: checkedInAt(chatGroupId) },
    select: { user_id: true, notification_preferences: true },
  })

  const userIds = members
    // A person who muted the room hears nothing from it (`lib/room-mute.ts`),
    // bell included — they still read the announcement in the room.
    .filter((m) => !isRoomMuted(m.notification_preferences))
    .map((m) => m.user_id)
    .filter((id) => id !== senderId)

  if (userIds.length === 0) return { sent: 0, failed: 0, noDevice: 0 }

  const preview = clip(announcementText, 100)

  return sendBulkPushNotifications({
    userIds,
    title: `📢 ${eventTitle}`,
    body: preview,
    data: { type: "announcement", chatGroupId, eventId },
  })
}

/**
 * Send notification for event updates (time change, cancellation, etc.)
 */
export async function notifyEventUpdate(
  recipientIds: string[],
  eventName: string,
  updateMessage: string,
  eventId: string,
  /** What the update is about, for the bell row's tile (`data.reason`): omitted for a reminder. */
  reason?: EventUpdateReason,
  changed?: string
): Promise<BulkPushResult> {
  return sendBulkPushNotifications({
    userIds: recipientIds,
    title: eventName,
    body: updateMessage,
    data: {
      type: "event_update",
      eventId,
      ...(reason && { reason }),
      ...(changed && { changed }),
    },
  })
}

/** `data.reason` on `event_update` and `event_changed`: the one that matters most when several moved. */
export type EventUpdateReason = "cancelled" | "time" | "venue"

export function reasonOf(changed: readonly string[]): EventUpdateReason | undefined {
  return (["cancelled", "time", "venue"] as const).find((r) => changed.includes(r))
}

/**
 * Somebody's report led to action (a message or post taken down, an account
 * suspended, a listing delisted, a crew hidden or dissolved). Says that and
 * nothing else: not what, not whom, because a lock screen is read by others and
 * the reported person is never told who reported them. A report that was
 * dismissed sends nothing. Not toggleable: it is a safety message, and it has
 * no switch under `push_enabled`.
 */
export async function notifyReportActioned(reporterId: string): Promise<boolean> {
  return sendPushNotification({
    userId: reporterId,
    title: "We acted on your report",
    body: "Thanks for telling us. We took action on it.",
    data: { type: "report_actioned" },
  })
}

/**
 * The time, the venue or the status of an event the recipients are going to
 * changed (Flow 3 · 3.1). `changed` is what moved: `time`, `venue`,
 * `cancelled`, comma-joined. A build that predates the kind is sent an
 * `event_update` in its place (`payloadFor`).
 */
export async function notifyEventChanged(
  recipientIds: string[],
  eventName: string,
  message: string,
  eventId: string,
  changedFields: string,
  /** What it was and is, so the row can say "New time: 9:30 PM, was 8:00 PM" (Flow 9 A). */
  move?: EventMove
): Promise<BulkPushResult> {
  const reason = reasonOf(changedFields.split(","))
  return sendBulkPushNotifications({
    userIds: recipientIds,
    title: eventName,
    body: message,
    data: { type: "event_changed", eventId, changed: changedFields, ...(reason && { reason }), ...move },
  })
}

/**
 * The one change an `event_changed` row spells out (`data.field`, `data.from`, `data.to`): the start time as two ISO
 * instants with the event's IANA `timeZone` (the app writes them in the event city's zone, no zone label), or the venue
 * as two names. `from` is left off when there was none. Time first when both moved, as `reasonOf` ranks them.
 */
export type EventMove =
  | { field: "time"; from: string; to: string; timeZone: string }
  | { field: "venue"; from?: string; to: string }
