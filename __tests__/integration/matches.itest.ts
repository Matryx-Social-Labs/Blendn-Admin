import { matchesForEvent, openIfMutual } from "@/lib/matches"
import { mayConverse } from "@/lib/conversations"
import { resolveUserRef, roomHandle } from "@/lib/room-handle"
import { recordWave } from "@/lib/waves"

import { cleanup, closeDb, db, makeEvent, makeUser, occurrenceOf } from "./helpers"

/**
 * The match surface, against a real database.
 *
 * The unit tests cover the ranking judgment. These cover the things only a real
 * database can get wrong: who is eligible to appear at all, whether a block
 * actually hides someone, and whether two waves open exactly one
 * conversation.
 */

const users: string[] = []
const events: string[] = []

async function attend(
  userId: string,
  eventId: string,
  opts: { kind?: "attendee" | "staff"; status?: "checked_in" | "checked_out" } = {}
) {
  await db.event_check_ins.create({
    data: {
      user_id: userId,
      event_id: eventId,
      occurrence_id: await occurrenceOf(eventId),
      check_in_time: new Date(),
      status: opts.status ?? "checked_in",
      kind: opts.kind ?? "attendee",
    },
  })
}

async function interest(userId: string, categoryId: string) {
  await db.user_interests.create({ data: { user_id: userId, category_id: categoryId } })
}

/*
 * Tracked, because nothing else deletes these.
 *
 * `cleanup(users, events)` takes users and events; categories were created and
 * left behind by every run. CI never notices — each job gets a fresh database —
 * but a local Postgres reused across a day accumulates them, and 58 rows named
 * "Techno" is what the admin taxonomy screen was rendering when it was opened
 * to be redesigned. A fixture that only tidies up in the environment where
 * tidiness does not matter is not tidying up.
 */
const categories: string[] = []

async function makeCategory(name: string) {
  const c = await db.categories.create({
    data: { name, slug: `${name}-${Math.random().toString(36).slice(2, 8)}` },
  })
  categories.push(c.id)
  return c.id
}

async function room() {
  const host = await makeUser("mx-host", "organizer")
  users.push(host)
  const eventId = await makeEvent(host)
  events.push(eventId)
  await db.chat_groups.create({ data: { event_id: eventId, name: "room", status: "active" } })
  return eventId
}

afterAll(async () => {
  await cleanup(users, events)
  // Interests first: `user_interests.category` is `onDelete: Cascade`, but the
  // users are already gone by here, so this is belt and braces against a run
  // that failed part-way through.
  if (categories.length) {
    await db.user_interests.deleteMany({ where: { category_id: { in: categories } } })
    await db.categories.deleteMany({ where: { id: { in: categories } } })
  }
  await closeDb()
})

describe("who can see the list at all", () => {
  it("refuses someone who never checked in", async () => {
    // A view of a room you were in, not a directory anyone can browse.
    const eventId = await room()
    const outsider = await makeUser("mx-out")
    users.push(outsider)
    expect(await matchesForEvent(eventId, outsider)).toBeNull()
  })

  it("shows the room to someone who attended", async () => {
    const eventId = await room()
    const [me, them] = await Promise.all([makeUser("mx-a"), makeUser("mx-b")])
    users.push(me, them)
    await attend(me, eventId)
    await attend(them, eventId)

    const matches = await matchesForEvent(eventId, me)
    // Named by their handle in this room, never the real id (SCRUM-371) — and
    // it is the same string the roster and `room:match` use for them.
    expect(matches!.map((m) => m.userId)).toEqual([roomHandle(eventId, them)])
    expect(resolveUserRef(matches![0].userId)).toEqual({ userId: them, eventId })
  })
})

describe("who appears in it", () => {
  it("leaves out staff", async () => {
    // Staff are working, not mingling — and it would be strange to offer the bar
    // manager as a match.
    const eventId = await room()
    const [me, crew] = await Promise.all([makeUser("mx-c"), makeUser("mx-crew")])
    users.push(me, crew)
    await attend(me, eventId)
    await attend(crew, eventId, { kind: "staff" })

    expect(await matchesForEvent(eventId, me)).toEqual([])
  })

  it("keeps people who have already left", async () => {
    // They were in the room with you. Ranking puts them lower; hiding them would
    // empty the screen an hour after doors.
    const eventId = await room()
    const [me, gone] = await Promise.all([makeUser("mx-d"), makeUser("mx-gone")])
    users.push(me, gone)
    await attend(me, eventId)
    await attend(gone, eventId, { status: "checked_out" })

    const matches = await matchesForEvent(eventId, me)
    expect(matches!.map((m) => resolveUserRef(m.userId)?.userId)).toEqual([gone])
    expect(matches![0].insideNow).toBe(false)
  })

  it("fills a short page with people inside now before people who left (SCRUM-1055)", async () => {
    // Staging: 570 check-ins, 3 inside, and Meet next empty, because the 50
    // were all leavers with more in common. A page of one stands in for 50.
    const eventId = await room()
    const [me, goneA, goneB, here, hidden, blocked] = await Promise.all([
      makeUser("mx-p"),
      makeUser("mx-gone-a"),
      makeUser("mx-gone-b"),
      makeUser("mx-here"),
      makeUser("mx-hidden"),
      makeUser("mx-pblocked"),
    ])
    users.push(me, goneA, goneB, here, hidden, blocked)
    await attend(me, eventId)
    for (const u of [goneA, goneB]) await attend(u, eventId, { status: "checked_out" })
    for (const u of [here, hidden, blocked]) await attend(u, eventId)
    // Ten more who left with nothing in common: a room big enough that a shared
    // interest is rare, so the two leavers who share two outscore the one inside.
    const fillers = await Promise.all(Array.from({ length: 10 }, (_, i) => makeUser(`mx-left-${i}`)))
    users.push(...fillers)
    for (const u of fillers) await attend(u, eventId, { status: "checked_out" })
    for (const name of ["Techno", "Modular"]) {
      const category = await makeCategory(name)
      for (const u of [me, goneA, goneB]) await interest(u, category)
    }
    // Inside now, and still never listed: the partition is an order, not a door.
    await db.profiles.create({ data: { id: hidden, name: "Hidden", show_online: false } })
    await db.blocked_users.create({ data: { blocker_id: blocked, blocked_id: me } })

    const page = await matchesForEvent(eventId, me, 1)
    expect(page!.map((m) => resolveUserRef(m.userId)?.userId)).toEqual([here])

    // Control: the full deck still carries the leavers, after, and nobody hidden.
    const all = (await matchesForEvent(eventId, me))!.map((m) => resolveUserRef(m.userId)?.userId)
    expect(all[0]).toBe(here)
    expect(new Set(all.slice(1, 3))).toEqual(new Set([goneA, goneB]))
    expect(all).toHaveLength(13)
    expect(all).not.toContain(hidden)
    expect(all).not.toContain(blocked)
  })

  it("hides people blocked in either direction", async () => {
    const eventId = await room()
    const [me, blocked, blocker] = await Promise.all([
      makeUser("mx-e"),
      makeUser("mx-blocked"),
      makeUser("mx-blocker"),
    ])
    users.push(me, blocked, blocker)
    for (const u of [me, blocked, blocker]) await attend(u, eventId)

    await db.blocked_users.create({ data: { blocker_id: me, blocked_id: blocked } })
    await db.blocked_users.create({ data: { blocker_id: blocker, blocked_id: me } })

    expect(await matchesForEvent(eventId, me)).toEqual([])
  })

  it("hides, for good, the people the viewer reported -- and only for the reporter", async () => {
    // Report hides like a block does on the reporter's side, without blocking
    // (SCRUM-229 ruling): a reopened room must not bring the card back.
    const eventId = await room()
    const [me, reported, other] = await Promise.all([
      makeUser("mx-rp-me"),
      makeUser("mx-rp-reported"),
      makeUser("mx-rp-other"),
    ])
    users.push(me, reported, other)
    for (const u of [me, reported, other]) await attend(u, eventId)
    await db.user_reports.create({ data: { reporter_id: me, reported_id: reported, reason: "spam" } })

    const mine = await matchesForEvent(eventId, me)
    expect(mine!.map((m) => resolveUserRef(m.userId)?.userId)).toEqual([other])
    // The reported person is not told, and still sees the reporter.
    const theirs = await matchesForEvent(eventId, reported)
    expect(theirs!.map((m) => resolveUserRef(m.userId)?.userId).sort()).toEqual([me, other].sort())
    expect(await db.blocked_users.count({ where: { blocker_id: me } })).toBe(0)
  })
})

describe("the card", () => {
  it("names the shared interests rather than their ids", async () => {
    // A uuid explains nothing to the person reading it.
    const eventId = await room()
    const [me, them] = await Promise.all([makeUser("mx-f"), makeUser("mx-g")])
    users.push(me, them)
    await attend(me, eventId)
    await attend(them, eventId)

    const techno = await makeCategory("Techno")
    await interest(me, techno)
    await interest(them, techno)

    const matches = await matchesForEvent(eventId, me)
    expect(matches![0].sharedInterests).toEqual(["Techno"])
  })

  it("shows the room pseudonym, not the real name", async () => {
    const eventId = await room()
    const [me, them] = await Promise.all([makeUser("mx-h"), makeUser("mx-i")])
    users.push(me, them)
    await attend(me, eventId)
    await attend(them, eventId)

    const group = await db.chat_groups.findUniqueOrThrow({ where: { event_id: eventId } })
    await db.chat_group_members.create({
      data: { chat_group_id: group.id, user_id: them, anonymous_name: "Cosmic Panda" },
    })

    const matches = await matchesForEvent(eventId, me)
    expect(matches![0].displayName).toBe("Cosmic Panda")
    expect(JSON.stringify(matches)).not.toContain("Test mx-i")
  })

  it("says who is revealed: true only where the card names them (SCRUM-1067)", async () => {
    const eventId = await room()
    const [me, named, anon, nameless] = await Promise.all([makeUser("mx-r1"), makeUser("mx-r2"), makeUser("mx-r3"), makeUser("mx-r4")])
    users.push(me, named, anon, nameless)
    for (const u of [me, named, anon, nameless]) await attend(u, eventId)
    const group = await db.chat_groups.findUniqueOrThrow({ where: { event_id: eventId } })
    await db.chat_group_members.createMany({
      data: [
        { chat_group_id: group.id, user_id: named, anonymous_name: "Lunar Fox" },
        { chat_group_id: group.id, user_id: anon, anonymous_name: "Velvet Owl" },
        { chat_group_id: group.id, user_id: nameless, anonymous_name: "Amber Lynx" },
      ],
    })
    // Two revealed here; one of them has no name on the account, so the card still says the pseudonym.
    await db.event_match_preferences.createMany({
      data: [
        { event_id: eventId, user_id: named, revealed: true },
        { event_id: eventId, user_id: nameless, revealed: true },
      ],
    })
    await db.user.update({ where: { id: nameless }, data: { name: null } })

    const cards = (await matchesForEvent(eventId, me))!
    const by = (name: string) => cards.find((c) => c.displayName === name)
    expect(by("Test")).toMatchObject({ revealed: true })
    expect(by("Velvet Owl")).toMatchObject({ revealed: false })
    // Never "revealed" beside a pseudonym: the face would draw the pseudonym's initial as a name.
    expect(by("Amber Lynx")).toMatchObject({ revealed: false })
    expect(cards.every((c) => typeof c.revealed === "boolean")).toBe(true)
  })

  it("never says whether they liked you", async () => {
    // The one thing that would turn this into a different product.
    const eventId = await room()
    const [me, them] = await Promise.all([makeUser("mx-j"), makeUser("mx-k")])
    users.push(me, them)
    await attend(me, eventId)
    await attend(them, eventId)

    // A like from an installed build, as its row: the app waves now.
    await db.event_likes.create({ data: { event_id: eventId, liker_id: them, liked_id: me } })

    const matches = await matchesForEvent(eventId, me)
    expect(matches![0].youLiked).toBe(false)
    expect(Object.keys(matches![0])).not.toContain("theyLikedYou")
    expect(JSON.stringify(matches)).not.toMatch(/likedYou|likesYou/i)
  })
})

describe("waves", () => {
  /** What `POST /events/:id/waves` does once it has let the wave through. */
  const wave = async (eventId: string, from: string, to: string) => {
    await recordWave(eventId, from, to)
    return openIfMutual(eventId, from, to)
  }

  it("is not mutual on its own", async () => {
    const eventId = await room()
    const [me, them] = await Promise.all([makeUser("mx-l"), makeUser("mx-m")])
    users.push(me, them)

    expect(await wave(eventId, me, them)).toEqual({ mutual: false })
  })

  it("waving twice is the same as waving once", async () => {
    const eventId = await room()
    const [me, them] = await Promise.all([makeUser("mx-n"), makeUser("mx-o")])
    users.push(me, them)

    await wave(eventId, me, them)
    await wave(eventId, me, them)
    expect(await db.event_waves.count({ where: { event_id: eventId, from_id: me } })).toBe(1)
  })

  it("opens exactly one conversation when it becomes mutual", async () => {
    const eventId = await room()
    const [me, them] = await Promise.all([makeUser("mx-p"), makeUser("mx-q")])
    users.push(me, them)

    await wave(eventId, me, them)
    const back = await wave(eventId, them, me)

    expect(back.mutual).toBe(true)
    expect(back.conversationId).toBeDefined()
    // Both orderings resolve to the same row — the pair is sorted in one place.
    const count = await db.private_conversations.count({
      where: { OR: [{ user1_id: me }, { user2_id: me }] },
    })
    expect(count).toBe(1)
  })

  it("makes the pair able to converse, through the same gate as a request", async () => {
    // Two waves are two people agreeing to talk, which is what a message
    // request establishes. `mayConverse` accepts it for that reason rather than
    // through a special case.
    const eventId = await room()
    const [me, them] = await Promise.all([makeUser("mx-r"), makeUser("mx-s")])
    users.push(me, them)

    expect(await mayConverse(me, them)).toBe(false)
    await wave(eventId, me, them)
    await wave(eventId, them, me)
    expect(await mayConverse(me, them)).toBe(true)
  })

  it("is scoped to the event", async () => {
    // A wave is about a person in a particular room on a particular night.
    // Carrying it across events would make a room into a follower graph.
    const [eventA, eventB] = await Promise.all([room(), room()])
    const [me, them] = await Promise.all([makeUser("mx-t"), makeUser("mx-u")])
    users.push(me, them)

    await wave(eventA, me, them)
    expect(await wave(eventB, them, me)).toEqual({ mutual: false })
  })
})
