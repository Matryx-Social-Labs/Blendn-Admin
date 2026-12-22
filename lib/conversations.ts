// Relative, not "@/lib/db" — see lib/live-snapshot.ts for why. Enforced by
// __tests__/server-import-boundary.test.ts.
import { Prisma } from "@prisma/client"

import { db } from "./db"

/**
 * Opening a private conversation, in one place.
 *
 * There were two creation paths and they disagreed. `POST /conversations` sorted
 * the two ids before writing; the message-request accept handler wrote them in
 * request order (sender first). `private_conversations` has
 * `@@unique([user1_id, user2_id])`, so the same pair stored both ways produced
 * **two conversation rows for two people** — the constraint cannot see that
 * (a, b) and (b, a) are the same pair.
 *
 * Sorting is therefore not a detail of one handler. It is the only thing making
 * the unique constraint mean what it says, and it belongs where nobody has to
 * remember it.
 */
export function conversationPair(a: string, b: string): [string, string] {
  return [a, b].sort() as [string, string]
}

/** Thrown when a mutual like or accepted request lands on a closed pair. */
/** What a side is called when the room that made the match never named them. */
export const PSEUDONYM_FALLBACK = "Attendee"

export class ConversationClosedError extends Error {
  constructor() {
    super("This conversation was closed and cannot be reopened")
    this.name = "ConversationClosedError"
  }
}

/**
 * Find or create, always in canonical order. Safe against a concurrent create.
 *
 * **Refuses a closed pair rather than returning it.** The upsert used
 * `update: {}`, which was correct while every row was live and silently wrong
 * the moment closing existed: a fresh mutual like or an accepted message
 * request would get the *closed* row back — a dead conversation that reads as
 * live to the caller, sits invisible in both inboxes, and refuses every message
 * sent to it. Unmatching is permanent (nothing rematches a pair), so the honest
 * answer here is an error, not a row.
 *
 * `ctx` is optional because only one of the three callers has an event.
 * `likeAtEvent` passes it; the message-request accept handler and
 * `POST /conversations` do not, and their conversations keep null pseudonyms —
 * which is what makes them show real names, as they always have.
 */
export async function openConversation(
  a: string,
  b: string,
  ctx?: {
    eventId?: string
    /** Room pseudonym per user id, snapshotted at creation. */
    pseudonyms?: Record<string, string | null>
    /** User ids that start swapped: both sides of an accepted Lobby ask (the ask sheet's consent). */
    revealed?: readonly string[]
    /**
     * The board request this came out of.
     *
     * Recorded so `cameFromMatch` can tell a board conversation from a match:
     * both are pseudonymous, and without this the client would draw a match
     * opener on two people who agreed to share a car.
     */
    boardRequestId?: string
    /**
     * Opened between friends from the friends list. Recorded so the DM does
     * not count as "in a conversation" for room identity — see
     * `private_conversations.origin_friendship`.
     */
    friendship?: boolean
  },
  /*
   * Optional transaction client, as `closeConversation` takes one. The board's
   * accept opens the conversation inside the transaction that claims the ask
   * and spends the seat, so a failure here rolls all three back rather than
   * leaving an accepted ask and a spent seat with no conversation behind them.
   */
  client: Pick<typeof db, "private_conversations"> = db
) {
  const [user1_id, user2_id] = conversationPair(a, b)

  const existing = await client.private_conversations.findUnique({
    where: { user1_id_user2_id: { user1_id, user2_id } },
    select: { id: true, closed_at: true },
  })
  if (existing?.closed_at) throw new ConversationClosedError()
  if (existing) {
    /*
     * Deliberately not backfilled.
     *
     * A pair who already talked through a message request and *then* match at
     * an event keep the row they have: real names, no gating. They already know
     * each other, and retro-anonymising a live conversation would be absurd.
     */
    return client.private_conversations.findUniqueOrThrow({
      where: { user1_id_user2_id: { user1_id, user2_id } },
    })
  }

  const revealed = new Set(ctx?.revealed ?? [])
  return client.private_conversations.upsert({
    where: { user1_id_user2_id: { user1_id, user2_id } },
    create: {
      user1_id,
      user2_id,
      origin_event_id: ctx?.eventId ?? null,
      origin_board_request_id: ctx?.boardRequestId ?? null,
      origin_friendship: ctx?.friendship ?? false,
      // A conversation that came with pseudonyms is pseudonymous on BOTH sides: a
      // side the caller had none for is "Attendee", never null, because a null
      // pseudonym reads as "never was pseudonymous" and shows the real name.
      user1_pseudonym: ctx?.pseudonyms ? (ctx.pseudonyms[user1_id] ?? PSEUDONYM_FALLBACK) : null,
      user2_pseudonym: ctx?.pseudonyms ? (ctx.pseudonyms[user2_id] ?? PSEUDONYM_FALLBACK) : null,
      // Only a Lobby accept starts swapped (both sides); a match starts with neither.
      user1_revealed: revealed.has(user1_id),
      user2_revealed: revealed.has(user2_id),
    },
    // Lost the create race: another request made the row a moment ago. Take it.
    update: {},
  })
}

/**
 * Close a conversation. Mutual, soft, and one-way.
 *
 * Mutual because a one-sided hide leaves the other person messaging into a
 * conversation you have left — no replies, but they can keep writing, which is
 * a harassment vector rather than a courtesy.
 *
 * Soft because the person most motivated to erase a conversation is the one
 * being reported in it. `message_reports.message_id` carries no foreign key, so
 * a hard delete leaves the report standing with its evidence gone and the admin
 * queue unable to resolve an author to suspend.
 *
 * Idempotent: closing twice keeps the first close, so a double tap or a retry
 * never rewrites who left or when.
 */
export async function closeConversation(
  conversationId: string,
  closedBy: string,
  reason: "unmatch" | "block",
  /*
   * Optional transaction client, so a caller that has to close a conversation
   * alongside other writes can do it atomically without reimplementing this.
   * The block route needs that — a block row written with the conversation
   * left open is a "block" that only stops sending — and inlining the update
   * there would put the closing rule in two places.
   */
  client: Pick<typeof db, "private_conversations"> = db
) {
  return client.private_conversations.updateMany({
    where: { id: conversationId, closed_at: null },
    data: { closed_at: new Date(), closed_by: closedBy, closed_reason: reason },
  })
}

/**
 * Everyone this user has blocked, plus everyone who has blocked them.
 *
 * Blocks are symmetric in effect even though the row is directional: neither
 * person should see the other, whichever way round it was filed. Used to keep a
 * blocked person out of the room chat — the history, the live socket and the
 * push — which `blocked_users` had never been consulted for.
 */
export async function blockCounterparties(userId: string): Promise<string[]> {
  const rows = await db.blocked_users.findMany({
    where: { OR: [{ blocker_id: userId }, { blocked_id: userId }] },
    select: { blocker_id: true, blocked_id: true },
  })
  return [...new Set(rows.map((r) => (r.blocker_id === userId ? r.blocked_id : r.blocker_id)))]
}

/** `blockCounterparties` for several people in one read: each one's counterparties, by id. */
export async function blockCounterpartiesMany(userIds: readonly string[]): Promise<Map<string, string[]>> {
  const ids = new Set(userIds)
  const rows = await db.blocked_users.findMany({
    where: { OR: [{ blocker_id: { in: [...ids] } }, { blocked_id: { in: [...ids] } }] },
    select: { blocker_id: true, blocked_id: true },
  })
  const byUser = new Map<string, Set<string>>([...ids].map((id) => [id, new Set<string>()]))
  for (const r of rows) {
    if (ids.has(r.blocker_id)) byUser.get(r.blocker_id)!.add(r.blocked_id)
    if (ids.has(r.blocked_id)) byUser.get(r.blocked_id)!.add(r.blocker_id)
  }
  return new Map([...byUser].map(([id, set]) => [id, [...set]]))
}

/**
 * Whose lines, typing and Lobby posts `viewerId` never sees, in every kind of
 * room (SCRUM-1476): everybody in a block with them either way, everybody they
 * closed a conversation with (an unmatch is permanent, whoever made it), and
 * everybody they reported (any status, so a closed report does not bring the
 * person back and tell the reporter the outcome). `hiddenInRooms` without the
 * friends: a friend under a pseudonym in chat is deliberate. For the history,
 * the rooms list and the Lobby's asks; a crew's and a Blend's doors keep
 * closed pairs out already, so there it is blocks and reports.
 */
export function keptApartIn(viewerId: string): Promise<string[]> {
  return apartFrom(viewerId, Prisma.sql`SELECT reported_id FROM user_reports WHERE reporter_id = ${viewerId}`)
}

/**
 * `keptApartIn` turned round, for what one person sends into a room (a line,
 * typing, a departure): the people who must not receive it. The same blocks
 * and closed pairs, and whoever reported THEM: a report is one direction, so
 * the reported person still hears the reporter. One indexed statement per
 * send, however many are in the room.
 */
export function keptApartFrom(authorId: string): Promise<string[]> {
  return apartFrom(authorId, Prisma.sql`SELECT reporter_id FROM user_reports WHERE reported_id = ${authorId}`)
}

/** Both lists in one statement: blocks either way, closed pairs, and the report side given. */
async function apartFrom(userId: string, reports: Prisma.Sql): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT blocked_id AS id FROM blocked_users WHERE blocker_id = ${userId}
    UNION SELECT blocker_id FROM blocked_users WHERE blocked_id = ${userId}
    UNION SELECT CASE WHEN user1_id = ${userId} THEN user2_id ELSE user1_id END FROM private_conversations
      WHERE closed_at IS NOT NULL AND (user1_id = ${userId} OR user2_id = ${userId})
    UNION ${reports}`
  return rows.map((r) => r.id)
}

/** The other user in every closed pair involving this user. */
export async function closedPairKeys(userId: string): Promise<Set<string>> {
  const rows = await db.private_conversations.findMany({
    where: {
      closed_at: { not: null },
      OR: [{ user1_id: userId }, { user2_id: userId }],
    },
    select: { user1_id: true, user2_id: true },
  })
  return new Set(rows.map((r) => (r.user1_id === userId ? r.user2_id : r.user1_id)))
}

/**
 * Has either side blocked the other?
 *
 * Checked in both directions. `blocked_users` is directional, and a block is
 * meant to stop the conversation, not just one person's half of it — the
 * existing DM send path only looked one way, so someone you had blocked could
 * still be messaged by you, which is not what "block" means to either party.
 */
export async function blockedEitherWay(
  a: string,
  b: string,
  client: Pick<Prisma.TransactionClient, "blocked_users"> = db
): Promise<boolean> {
  const row = await client.blocked_users.findFirst({
    where: {
      OR: [
        { blocker_id: a, blocked_id: b },
        { blocker_id: b, blocked_id: a },
      ],
    },
    select: { id: true },
  })
  return row !== null
}

/**
 * Pairs (a, b) across two sides with a report between them, as `a|b` keys both
 * ways, like `blocksBetween` (lib/crews/blocks.ts): filed by either one, and
 * whatever became of it. It may only ever keep people apart: what is refused on
 * it is answered as if there were nothing there, so nobody learns of a report.
 */
export async function reportsBetween(
  as: readonly string[],
  bs: readonly string[],
  client: Pick<Prisma.TransactionClient, "user_reports"> = db
): Promise<Set<string>> {
  return new Set((await firstReportsBetween(as, bs, client)).keys())
}

/** `reportsBetween`, with the time of each pair's first report: what was shown before it stays shown (`isAfterReport`). */
export async function firstReportsBetween(
  as: readonly string[],
  bs: readonly string[],
  client: Pick<Prisma.TransactionClient, "user_reports"> = db
): Promise<Map<string, Date>> {
  // Once each: somebody in ten crews comes ten times, and each id is bound twice.
  const [A, B] = [[...new Set(as)], [...new Set(bs)]]
  const rows = await client.user_reports.findMany({
    where: { OR: [{ reporter_id: { in: A }, reported_id: { in: B } }, { reporter_id: { in: B }, reported_id: { in: A } }] },
    select: { reporter_id: true, reported_id: true, created_at: true },
    // Newest first, so the first report is the one a pair's key ends with.
    orderBy: { created_at: "desc" },
  })
  return new Map(
    rows.flatMap((r) => [
      [`${r.reporter_id}|${r.reported_id}`, r.created_at] as const,
      [`${r.reported_id}|${r.reporter_id}`, r.created_at] as const,
    ])
  )
}

/** Was this done after the first report between anybody on one side and anybody on the other? Pure. */
export function isAfterReport(firstReports: ReadonlyMap<string, Date>, as: readonly string[], bs: readonly string[], at: Date): boolean {
  return as.some((a) =>
    bs.some((b) => {
      const first = firstReports.get(`${a}|${b}`)
      return first !== undefined && at >= first
    })
  )
}

/**
 * May these two hold a private conversation?
 *
 * DMs are gated behind a message request the other person accepted — that is the
 * product's stated guarantee, and the whole reason the room is pseudonymous.
 * `POST /conversations` bypassed it completely: it created a conversation from
 * nothing but two user ids, so the gate existed only on the screen that happened
 * to use it.
 *
 * An already-open conversation counts, so this stays true for pairs who
 * connected before the check existed.
 */
export async function mayConverse(a: string, b: string): Promise<boolean> {
  const [user1_id, user2_id] = conversationPair(a, b)
  const [accepted, existing] = await Promise.all([
    db.message_requests.findFirst({
      where: {
        status: "accepted",
        OR: [
          { sender_id: a, recipient_id: b },
          { sender_id: b, recipient_id: a },
        ],
      },
      select: { id: true },
    }),
    db.private_conversations.findUnique({
      where: { user1_id_user2_id: { user1_id, user2_id } },
      select: { id: true },
    }),
  ])
  return accepted !== null || existing !== null
}

/**
 * Have these two ever been in the same room?
 *
 * Message requests had no such test: any authenticated caller could request any
 * user id, which makes the whole product a directory of strangers rather than a
 * way to talk to people you met somewhere.
 *
 * **Ever, not right now.** Requiring current co-presence would be tighter and
 * wrong — the most ordinary use of this feature is thinking better of it on the
 * way home and messaging someone the next morning. The room is where you earn
 * the right to ask; it does not expire when you leave it.
 *
 * `check_in_time: not null` matters: an RSVP is not attendance, and someone who
 * merely intended to come was never in the room with anyone.
 *
 * At a venue's day the windows must have overlapped (below).
 *
 * `within` asks about one room only: where a request says the two met (Flow 5).
 */
export async function haveSharedAnEvent(a: string, b: string, within?: string): Promise<boolean> {
  const mine = await db.event_check_ins.findMany({
    where: { user_id: a, check_in_time: { not: null }, ...(within && { event_id: within }) },
    select: { event_id: true, event: { select: { kind: true } } },
    distinct: ["event_id"],
  })
  if (mine.length === 0) return false

  const events = mine.filter((m) => m.event.kind !== "venue_day").map((m) => m.event_id)
  const days = mine.filter((m) => m.event.kind === "venue_day").map((m) => m.event_id)

  const overlap = events.length
    ? await db.event_check_ins.findFirst({
        where: { user_id: b, check_in_time: { not: null }, event_id: { in: events } },
        select: { id: true },
      })
    : null
  if (overlap) return true
  if (days.length === 0) return false

  /*
   * A venue's day is not an evening: two people live there at noon and at
   * midnight never met. So at a venue day, sharing the room means windows
   * that overlapped — two presence sessions on the same day, each arriving
   * before the other left (D-x4).
   */
  const met = await db.$queryRaw<{ one: number }[]>`
    SELECT 1 AS one
      FROM presence_sessions pa
      JOIN presence_sessions pb ON pb.occurrence_id = pa.occurrence_id AND pb.user_id = ${b}
     WHERE pa.user_id = ${a}
       AND pa.event_id = ANY(${days}::uuid[])
       AND pa.arrived_at < COALESCE(pb.departed_at, now())
       AND pb.arrived_at < COALESCE(pa.departed_at, now())
     LIMIT 1
  `
  return met.length > 0
}
