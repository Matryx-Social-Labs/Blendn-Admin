import { logger } from "@/lib/logger"
import { NextRequest } from "next/server"

import {
  asTheAskerSees,
  boardPseudonymsAcross,
  isLiveRequest,
  isLiveToTheAsker,
  liveRequest,
  lobbyNotClosed,
  outstandingAsk,
  VISIBLE_TO_AUTHOR,
} from "@/lib/board-access"
import { keptApartIn } from "@/lib/conversations"
import { db } from "@/lib/db"
import { getAuthenticatedUser } from "@/lib/mobile-auth"
import { REACHABLE } from "@/lib/room-people"
import {
  successResponse,
  unauthorizedResponse,
  serverErrorResponse,
} from "@/lib/api-response"

/**
 * Both directions of one person's board requests.
 *
 * ## Why one endpoint and not two
 *
 * "Who is waiting on me" and "what am I waiting on" are the same screen: the
 * only useful thing to do with an outstanding ask is see it beside the answers
 * you owe. Two endpoints would also mean two pseudonym resolutions of the same
 * people at the same events, which is how one person acquires two names.
 *
 * Not scoped to an event, deliberately. A request is answered from a
 * notification days after the board was last opened, and the event it belongs
 * to is a thing to render rather than a thing to ask for.
 */

/** One page. A person with more outstanding asks than this has a cap problem. */
const PAGE = 50

// GET /api/mobile/board/requests
export async function GET(request: NextRequest) {
  try {
    const user = await getAuthenticatedUser(request)
    if (!user) return unauthorizedResponse("Authentication required")

    const select = {
      id: true,
      status: true,
      message: true,
      created_at: true,
      decided_at: true,
      asker_withdrawn_at: true,
      from_user_id: true,
      to_user_id: true,
      event_id: true,
      // `created_at` picks the event's pseudonym scheme without a lookup per event (`boardPseudonymsAcross`).
      event: { select: { id: true, title: true, start_time: true, end_time: true, created_at: true } },
      post: { select: { id: true, kind: true, body: true, deleted_at: true } },
    } as const

    /*
     * One clock for the page. Calling `new Date()` per row would let the top of
     * a list and the bottom of it answer differently about an event ending
     * mid-render — rare, and the kind of rare that is impossible to reproduce.
     */
    const now = new Date()
    // Nobody this person's chat hides: a block either way, a closed pair, somebody they reported (`keptApartIn`).
    const blockedIds = await keptApartIn(user.userId)
    const blocked = new Set(blockedIds)
    const newest = { created_at: "desc" as const }
    // A closed Lobby's asks are in no list (SCRUM-1026): kept server-side only, then purged.
    const open = lobbyNotClosed(now)
    // Both people can be reached (`REACHABLE`): an ask with a deleted, suspended or locked account is in no list.
    const reachable = { from: REACHABLE, to: REACHABLE }

    /*
     * Each direction in three slices, so the page cannot be filled by history.
     *
     * One page ordered "pending first" put every lapsed ask — pending for ever,
     * because nothing closes one when its night ends — ahead of the accepted
     * ones, and fifty of those pushed the asks with conversations behind them
     * off the page. So: what still needs somebody (live), then what was
     * settled, then what lapsed. The live slice is small by construction — the
     * cap bounds an asker's, and an author answers theirs.
     */
    const [liveIn, settledIn, lapsedIn, liveOut, settledOut, lapsedOut] = await Promise.all([
      // An ask silenced at ask time (`silenced_at`) is never shown to its author.
      // An ask from somebody blocked either way, a closed pair or somebody you
      // reported is not shown (`keptApartIn`), and accepting is refused on it anyway.
      db.board_requests.findMany({
        where: { to_user_id: user.userId, ...reachable, ...VISIBLE_TO_AUTHOR, from_user_id: { notIn: blockedIds }, ...liveRequest(now) },
        orderBy: newest,
        take: PAGE,
        select,
      }),
      db.board_requests.findMany({
        where: { to_user_id: user.userId, ...reachable, ...VISIBLE_TO_AUTHOR, from_user_id: { notIn: blockedIds }, status: { not: "pending" }, ...open },
        orderBy: [{ status: "asc" }, newest],
        take: PAGE,
        select,
      }),
      db.board_requests.findMany({
        where: {
          to_user_id: user.userId,
          ...reachable,
          ...VISIBLE_TO_AUTHOR,
          from_user_id: { notIn: blockedIds },
          status: "pending",
          ...open,
          // any-kind: this person's own asks, sorted by whether their night is over; any room's ends the same way.
          OR: [{ event: { end_time: { lte: now } } }, { post: { deleted_at: { not: null } } }],
        },
        orderBy: newest,
        take: PAGE,
        select,
      }),
      /*
       * The asker's own. A declined ask is shown to them as pending
       * (`asTheAskerSees`) and has to sort as one: ordered on the stored enum
       * it would sit after the accepted ones — a "pending" row sorted among the
       * answered is the decline, delivered by position instead of by word.
       */
      db.board_requests.findMany({
        where: { from_user_id: user.userId, ...reachable, ...outstandingAsk(now, blockedIds) },
        orderBy: newest,
        take: PAGE,
        select,
      }),
      db.board_requests.findMany({
        where: {
          from_user_id: user.userId,
          ...reachable,
          ...open,
          OR: [
            { status: { in: ["accepted", "withdrawn"] } },
            { status: "declined", asker_withdrawn_at: { not: null } },
          ],
        },
        orderBy: newest,
        take: PAGE,
        select,
      }),
      db.board_requests.findMany({
        where: {
          from_user_id: user.userId,
          ...reachable,
          status: { in: ["pending", "declined"] },
          asker_withdrawn_at: null,
          ...open,
          // any-kind: as above — the asker's own, closed when the night is over.
          OR: [
            { event: { end_time: { lte: now } } },
            { post: { deleted_at: { not: null } } },
            { to_user_id: { in: blockedIds } },
          ],
        },
        orderBy: newest,
        take: PAGE,
        select,
      }),
    ])
    const incoming = [...liveIn, ...settledIn, ...lapsedIn].slice(0, PAGE)
    // Settled: accepted first (those have a conversation), then withdrawn —
    // stably, so each stays newest first.
    const settledOutSeen = settledOut
      .map(asTheAskerSees)
      .sort((a, b) => Number(a.status !== "accepted") - Number(b.status !== "accepted"))
    const outgoing = [...liveOut.map(asTheAskerSees), ...settledOutSeen, ...lapsedOut.map(asTheAskerSees)].slice(
      0,
      PAGE
    )

    /*
     * One pseudonym resolution for the whole page, grouped by event.
     *
     * A handle is per event, so the same person is a different name on two
     * boards — which is the point. Resolving per row would be a query per
     * request, and resolving without the event would be one identity across
     * events, which is the cross-event correlation the pseudonyms exist to
     * prevent.
     */
    const rows = [...incoming, ...outgoing]
    const byEvent = new Map<string, { createdAt: Date; userIds: Set<string> }>()
    for (const r of rows) {
      const counterpart = r.from_user_id === user.userId ? r.to_user_id : r.from_user_id
      const entry = byEvent.get(r.event_id) ?? { createdAt: r.event.created_at, userIds: new Set<string>() }
      entry.userIds.add(counterpart)
      byEvent.set(r.event_id, entry)
    }
    const resolved = await boardPseudonymsAcross(byEvent)

    const shape = (r: (typeof rows)[number]) => {
      const mine = r.from_user_id === user.userId
      const counterpart = mine ? r.to_user_id : r.from_user_id
      // To the asker, an ask to somebody their chat hides (`keptApartIn`) reads as an ask on a
      // withdrawn post: no words, not live (see `outstandingAsk`).
      const postGone = r.post.deleted_at !== null || (mine && blocked.has(r.to_user_id))
      return {
        id: r.id,
        status: r.status,
        message: r.message,
        createdAt: r.created_at,
        decidedAt: r.decided_at,
        /*
         * Whether there is still anything to answer. `pending` outlives its
         * event — nothing closes a request at the end of the night — so a card
         * rendered on `status` alone waits for ever on an evening that already
         * happened. To the asker a declined ask is still pending and lapses
         * here like any other, which is the same answer the reveal flow
         * gives: no verdict is delivered, because both mean move on.
         */
        live: mine ? isLiveToTheAsker(r, blocked, now) : isLiveRequest(r, now),
        /** The pseudonym, never the name. Accepting is what exchanges those. */
        counterpart: resolved.get(r.event_id)?.get(counterpart) ?? "Attendee",
        event: { id: r.event.id, title: r.event.title, startTime: r.event.start_time },
        // A withdrawn or removed post's words leave with it (SCRUM-301).
        post: { id: r.post.id, kind: r.post.kind, body: postGone ? null : r.post.body },
      }
    }

    return successResponse({
      /** Waiting on you. */
      incoming: incoming.map(shape),
      /** Waiting on them. */
      outgoing: outgoing.map(shape),
    })
  } catch (error) {
    logger.error("Board requests list error", {
      error: error instanceof Error ? error.message : String(error),
    })
    return serverErrorResponse("Failed to load your requests")
  }
}
