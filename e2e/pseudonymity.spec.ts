import { test, expect, request as playwrightRequest } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"

import { signAccessToken } from "../lib/mobile-auth"

/**
 * E11 - the promise the product is built on.
 *
 * *"You cannot know who I am unless I say so."* Pseudonymity is what makes
 * expressing interest free, which is what makes approaching someone without
 * risking rejection possible. Every other feature is downstream of it.
 *
 * Nine findings in the register were one leak: a route hand-building
 * `{ id, name, image }` without asking whether this viewer may see this
 * subject. They were fixed one at a time. This asserts the *property* rather
 * than any one of them - no room surface may carry another attendee's real
 * name to somebody who has not been shown it.
 *
 * ## The control is the whole test
 *
 * "No real names in the response" passes trivially against a world where
 * nobody has a real name, an empty room, or a 500. So this asserts, in order:
 * the seeded attendees **do** have names, the room **does** contain other
 * people, the surfaces **do** answer, and the viewer's own name **is**
 * serialised by the same stack - and only then that no peer's name appears.
 *
 * Without those, a green result here would mean nothing at all, and it would
 * mean nothing in the most reassuring possible way.
 *
 * ## And not their real id either (SCRUM-371)
 *
 * A name is not the only thing that identifies. A friend holds your real user
 * id, and every one of these surfaces used to send it beside your pseudonym.
 * They send a per-event room handle for everyone but the viewer now, so no
 * peer's real id may appear either — while the viewer's own may, and must be
 * the one `/users/:id` answers with.
 */

const db = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: process.env.DATABASE_URL,
    /*
     * One connection, because a spec file queries sequentially.
     *
     * Tidiness, not a fix, and the distinction is worth keeping. I capped these
     * believing five spec pools of ten, plus the server's twenty, were
     * exhausting Postgres' hundred and hanging CI. Measured: peak connections
     * were **21 with the caps and 21 without** — node-postgres pools lazily and
     * these specs never open more than one. The hypothesis was arithmetic, not
     * evidence.
     *
     * The real cause was the organisation being over its Actions minutes; `e2e`
     * is the longest job and so the only one reclaimed. The cap stays because
     * ten connections for a sequential file is still wrong, not because it
     * changed anything.
     */
    max: 1,
  }),
})

test.afterAll(async () => {
  await db.$disconnect()
})

async function liveRoom() {
  const now = new Date()
  const event = await db.events.findFirst({
    where: {
      deleted_at: null,
      status: "published",
      start_time: { lte: new Date(now.getTime() + 2 * 3_600_000) },
      end_time: { gte: now },
    },
    select: { id: true, title: true },
  })
  if (!event) return null

  const checkIns = await db.event_check_ins.findMany({
    where: { event_id: event.id },
    select: { user_id: true },
  })
  const people = await db.user.findMany({
    where: { id: { in: checkIns.map((c) => c.user_id) } },
    select: { id: true, name: true, email: true },
  })
  return { event, people }
}

test.describe("a room never carries another attendee's real name", () => {
  test("the seeded room has named people in it", async () => {
    const room = await liveRoom()
    expect(
      room,
      "No event is inside its check-in window. `seed-qa.ts` places events relative to " +
        "Date.now(), so its live event ages out after ~3 hours - re-run `npm run seed:qa -- --apply`."
    ).toBeTruthy()

    // The control. Every assertion below is only meaningful because these hold.
    expect(room!.people.length, "the room must have more than one person in it").toBeGreaterThan(1)
    const named = room!.people.filter((p) => p.name && p.name.trim().length > 2)
    expect(
      named.length,
      "the attendees must actually have real names, or 'no real names leaked' is vacuous"
    ).toBeGreaterThan(1)
  })

  test("no room surface leaks one attendee's name to another", async ({ baseURL }) => {
    /*
     * Per-surface timing, kept.
     *
     * It cost nothing and it is the kind of number that is missing exactly
     * when it is wanted — these three routes take ~30ms locally, so a CI log
     * showing seconds would say something real by contrast.
     *
     * The 120s budget that briefly sat here is gone: this spec was suspected
     * of hanging in CI and was not. The job was being reclaimed mid-run
     * because the organisation is over its Actions minutes, and `e2e` is the
     * only job still running by then — the shorter ones finish first and slip
     * through. No test was ever at fault.
     */
    const room = await liveRoom()
    test.skip(!room, "no live event - see the test above")

    const [viewer, ...others] = room!.people
    const named = others.filter((p) => p.name && p.name.trim().length > 2)
    expect(named.length, "need at least one other named attendee").toBeGreaterThan(0)

    const ctx = await playwrightRequest.newContext({
      baseURL,
      extraHTTPHeaders: { Authorization: `Bearer ${signAccessToken(viewer.id, viewer.email!)}` },
    })

    /*
     * The three surfaces a checked-in attendee reads about the people around
     * them. Each has leaked in the past: `/chat` through the message author,
     * `/checkins` through the `{ userId, pseudonym }` pair the socket also
     * emitted, and `/matches` through the card.
     */
    const surfaces = [
      `/api/mobile/events/${room!.event.id}/chat`,
      `/api/mobile/events/${room!.event.id}/checkins`,
      `/api/mobile/events/${room!.event.id}/matches`,
    ]

    const leaked: string[] = []
    for (const url of surfaces) {
      const startedAt = Date.now()
      const res = await ctx.get(url)
      // eslint-disable-next-line no-console -- the point is the CI log
      console.log(`  [timing] ${url} -> ${res.status()} in ${Date.now() - startedAt}ms`)
      expect(res.status(), `${url} must answer, or this proves nothing`).toBeLessThan(400)
      const body = await res.text()
      for (const person of named) {
        if (body.includes(person.name!)) leaked.push(`${url} carried "${person.name}"`)
        if (person.email && body.includes(person.email)) {
          leaked.push(`${url} carried "${person.email}"`)
        }
      }
      for (const person of others) {
        if (body.includes(`"${person.id}"`)) leaked.push(`${url} carried the real id of ${person.id}`)
      }
    }

    // Positive control, same context and the same serialisation stack: the
    // viewer's own name *is* returned. Without this, a stack that had stopped
    // emitting names at all would read as a pass.
    const ownProfile = await ctx.get(`/api/mobile/users/${viewer.id}`)
    expect(ownProfile.status()).toBeLessThan(400)
    const own = await ownProfile.text()
    expect(
      own.includes(viewer.name ?? " "),
      "the viewer's own name must still be served - otherwise the absence above is not a gate"
    ).toBe(true)
    // And the viewer's own id, by the same stack: the absence of everyone
    // else's above is the handle, not a serialiser that dropped ids.
    expect(own.includes(`"${viewer.id}"`), "the viewer's own id must still be served").toBe(true)

    await ctx.dispose()

    expect(
      { leaked, hint: leaked.length ? "A room surface carried a real name to a peer." : "" },
      "pseudonymity is the promise every other feature is downstream of"
    ).toEqual({ leaked: [], hint: "" })
  })

  test("the room's own lists carry handles, never a peer's name, email or id", async ({ baseURL }) => {
    /*
     * The room's own routes (SCRUM-282). The surfaces above reach the room
     * through its event; the app's chat screen pages it and opens its member
     * list through `/chat/groups/:id/…`, which build their payloads separately
     * — and the member list was not read anywhere. Checked the same way, with
     * the same controls: another member's words and handle must be there.
     */
    const now = new Date()
    const group = await db.chat_groups.findFirst({
      where: {
        status: "active",
        event: { deleted_at: null, status: "published", end_time: { gte: now } },
        members: { some: { status: "active", role: "member" } },
        messages: { some: { deleted_at: null } },
      },
      select: {
        id: true,
        members: { where: { status: "active", role: "member" }, select: { user_id: true, anonymous_name: true } },
      },
    })
    test.skip(!group, "no live room - see the first test")
    const members = await db.user.findMany({
      where: { id: { in: group!.members.map((m) => m.user_id) } },
      select: { id: true, name: true, email: true },
    })
    /*
     * The controls: another member's words and handle must be in what the viewer
     * reads. A room's history leaves out anybody in a block with the viewer, a
     * closed pair and anybody they reported (SCRUM-1476), so the words are a
     * line by somebody else, of the first member with such a line to read.
     */
    const keptApartFrom = async (viewerId: string) => {
      const [blocks, closed, reported] = await Promise.all([
        db.blocked_users.findMany({ where: { OR: [{ blocker_id: viewerId }, { blocked_id: viewerId }] }, select: { blocker_id: true, blocked_id: true } }),
        db.private_conversations.findMany({ where: { closed_at: { not: null }, OR: [{ user1_id: viewerId }, { user2_id: viewerId }] }, select: { user1_id: true, user2_id: true } }),
        db.user_reports.findMany({ where: { reporter_id: viewerId }, select: { reported_id: true } }),
      ])
      return new Set([...blocks.flatMap((b) => [b.blocker_id, b.blocked_id]), ...closed.flatMap((c) => [c.user1_id, c.user2_id]), ...reported.map((r) => r.reported_id)])
    }
    let pick: { viewer: (typeof members)[number]; theirs: { content: string } } | null = null
    for (const candidate of members) {
      const apart = await keptApartFrom(candidate.id)
      const line = await db.chat_messages.findFirst({
        where: {
          chat_group_id: group!.id,
          user_id: { in: members.filter((p) => p.id !== candidate.id && !apart.has(p.id)).map((p) => p.id) },
          deleted_at: null,
          // A bare `not` would drop every NULL status, which is what the seed writes.
          OR: [{ moderation_status: null }, { moderation_status: { not: "hidden" } }],
        },
        select: { content: true },
      })
      if (line) {
        pick = { viewer: candidate, theirs: line }
        break
      }
    }
    expect(pick, "the room must hold a message from someone other than the viewer that the viewer may read").not.toBeNull()
    const { viewer, theirs } = pick!
    const others = members.filter((p) => p.id !== viewer.id)
    const named = others.filter((p) => p.name && p.name.trim().length > 2)
    expect(named.length, "need at least one other named member").toBeGreaterThan(0)
    const handles = group!.members.filter((m) => m.user_id !== viewer.id).flatMap((m) => (m.anonymous_name ? [m.anonymous_name] : []))

    const ctx = await playwrightRequest.newContext({
      baseURL,
      extraHTTPHeaders: { Authorization: `Bearer ${signAccessToken(viewer.id, viewer.email!)}` },
    })
    const leaked: string[] = []
    for (const [url, control] of [
      [`/api/mobile/chat/groups/${group!.id}/messages`, theirs.content],
      [`/api/mobile/chat/groups/${group!.id}/participants`, handles],
    ] as const) {
      const res = await ctx.get(url)
      expect(res.status(), `${url} must answer, or this proves nothing`).toBeLessThan(400)
      const body = await res.text()
      const shown = typeof control === "string" ? [control] : control
      expect(shown.some((c) => body.includes(c)), `${url} must carry another member's words or handle`).toBe(true)
      for (const person of named) if (body.includes(person.name!)) leaked.push(`${url} carried "${person.name}"`)
      for (const person of others) {
        if (person.email && body.includes(person.email)) leaked.push(`${url} carried "${person.email}"`)
        if (body.includes(`"${person.id}"`)) leaked.push(`${url} carried the real id of ${person.id}`)
      }
    }
    await ctx.dispose()
    expect(leaked, "a room list carried a peer's identity").toEqual([])
  })

  test("no stored notification carries a real name", async () => {
    /*
     * `notifications` is the copy that outlives the push.
     *
     * A push notification is transient - it shows on a lock screen and is gone.
     * The row written beside it is permanent, sits outside every control that
     * guards `private_messages`, and was originally a verbatim copy of the
     * preview: message text and counterparty names, retained forever. That was
     * the single biggest obstacle to any privacy claim about DMs, encrypted or
     * not.
     *
     * `storedBodyFor` redacts the content-bearing kinds, and messages write no
     * row at all any more (`NOT_IN_THE_BELL`). This asserts the property that
     * both exist to produce, rather than asserting that either was called.
     * Pseudonyms are allowed - a pseudonym is what the room is for. Only real
     * names are forbidden.
     */
    const people = await db.user.findMany({
      where: { name: { not: null } },
      select: { name: true },
    })
    const realNames = people.map((p) => p.name!).filter((n) => n.trim().length > 3)
    expect(realNames.length, "the seed must have named accounts, or this is vacuous").toBeGreaterThan(3)

    const stored = await db.notifications.findMany({ select: { kind: true, title: true, body: true } })
    expect(stored.length, "the seed must have notifications, or this is vacuous").toBeGreaterThan(0)

    const leaked = stored
      .filter((n) => realNames.some((name) => n.body.includes(name) || n.title.includes(name)))
      .map((n) => `${n.kind}: ${JSON.stringify(n.body.slice(0, 60))}`)

    expect(
      { leaked, hint: leaked.length ? "A permanent row is holding a real name." : "" },
      "the stored copy outlives the push and sits outside the controls that guard the message"
    ).toEqual({ leaked: [], hint: "" })
  })
})
