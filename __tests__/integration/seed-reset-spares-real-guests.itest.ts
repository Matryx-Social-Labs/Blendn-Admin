import { resetSeededSocial } from "../../scripts/seed-reset"

import { db, cleanup, closeDb, makeUser, makeEvent, testId } from "./helpers"

/**
 * `seed-blr-scenarios --apply` re-seeds its current scenario nights. It cleared the seed's own RSVPs and check-ins,
 * but deleted the night's whole room, and with it a real person's membership and messages. It now resets the rows
 * of the seed's accounts and the QA set only, keeps a room a real person is in, and says how many rows it left
 * (SCRUM-1599). Real is `realPersonWhere` (scripts/test-accounts.ts), as for the delete guard (SCRUM-1596).
 * The staff accounts older seeds put on these nights are on no list the seed passes, so the reset names them itself
 * (SCRUM-1650), from `STAFF_ACCOUNT_EMAILS`; made up here.
 */
const STAFF = [1, 2, 3].map((n) => `${testId(`reset_staff_${n}`)}@example.com`)
beforeEach(() => {
  process.env.STAFF_ACCOUNT_EMAILS = STAFF.join(",")
})

const users: string[] = []
const events: string[] = []

afterAll(async () => {
  await cleanup(users, events)
  await closeDb()
})

async function crowdAccount(label: string) {
  const id = testId(label)
  await db.user.create({ data: { id, email: `${id}@crowd.blendn.invalid`, name: "Crowd" } })
  users.push(id)
  return id
}

async function night() {
  const organiser = await crowdAccount("reset_organiser")
  const id = await makeEvent(organiser)
  events.push(id)
  await db.events.update({ where: { id }, data: { slug: `blr-${testId("reset_night")}`, city: "Bengaluru", max_capacity: 6 } })
  const { id: occurrenceId } = await db.event_occurrences.findFirstOrThrow({ where: { event_id: id }, select: { id: true } })
  const room = await db.chat_groups.create({ data: { event_id: id, type: "event", name: "Night" } })
  return { id, occurrenceId, organiser, roomId: room.id }
}

async function attend(n: { id: string; occurrenceId: string; roomId: string }, userId: string, handle: string) {
  await db.event_rsvps.create({ data: { event_id: n.id, user_id: userId, status: "going" } })
  await db.event_check_ins.create({ data: { event_id: n.id, occurrence_id: n.occurrenceId, user_id: userId, status: "checked_in", check_in_time: new Date() } })
  await db.chat_group_members.create({ data: { chat_group_id: n.roomId, user_id: userId, anonymous_name: handle } })
  await db.chat_messages.create({ data: { chat_group_id: n.roomId, user_id: userId, content: `hello from ${handle}`, type: "text" } })
}

const rowsOf = (eventId: string, roomId: string, userId: string) =>
  Promise.all([
    db.event_rsvps.findMany({ where: { event_id: eventId, user_id: userId } }),
    db.event_check_ins.findMany({ where: { event_id: eventId, user_id: userId } }),
    db.chat_group_members.findMany({ where: { chat_group_id: roomId, user_id: userId } }),
    db.chat_messages.findMany({ where: { chat_group_id: roomId, user_id: userId } }),
  ])

it("leaves a real person's RSVP, check-in, room membership and message exactly as they were, and counts them", async () => {
  const n = await night()
  const crowd = await crowdAccount("reset_crowd")
  // Another QA account, not among the seed's: its RSVP and check-in are not the seed's to reset, nor real to count.
  const otherQa = await crowdAccount("reset_other_qa")
  const guest = await makeUser("reset_guest")
  users.push(guest)
  await attend(n, crowd, "Seed Otter")
  await attend(n, otherQa, "Other Otter")
  await attend(n, guest, "Real Heron")
  const before = await rowsOf(n.id, n.roomId, guest)

  const result = await resetSeededSocial(db, n.id, [crowd], n.organiser)

  expect(await rowsOf(n.id, n.roomId, guest)).toEqual(before)
  expect((await rowsOf(n.id, n.roomId, crowd)).flat()).toEqual([])
  expect((await rowsOf(n.id, n.roomId, otherQa)).map((rows) => rows.length)).toEqual([1, 1, 0, 0])
  expect(result).toEqual({ roomId: n.roomId, left: { rsvps: 1, going: 1, checkIns: 1, members: 1, messages: 1 } })
})

it("still deletes a room with only the QA accounts in it, and leaves nothing to count", async () => {
  const n = await night()
  const crowd = await crowdAccount("reset_crowd_only")
  await attend(n, crowd, "Seed Otter")

  const result = await resetSeededSocial(db, n.id, [crowd], n.organiser)

  expect(await db.chat_groups.count({ where: { id: n.roomId } })).toBe(0)
  expect(result).toEqual({ roomId: null, left: { rsvps: 0, going: 0, checkIns: 0, members: 0, messages: 0 } })
})

it.each([
  ["only a message", "messages"],
  ["only a membership", "members"],
] as const)("keeps the room of a real person with %s in it", async (_label, kind) => {
  const n = await night()
  const crowd = await crowdAccount(`reset_crowd_${kind}`)
  const guest = await makeUser(`reset_guest_${kind}`)
  users.push(guest)
  await attend(n, crowd, "Seed Otter")
  if (kind === "messages") await db.chat_messages.create({ data: { chat_group_id: n.roomId, user_id: guest, content: "hi", type: "text" } })
  else await db.chat_group_members.create({ data: { chat_group_id: n.roomId, user_id: guest, anonymous_name: "Real Heron" } })

  const result = await resetSeededSocial(db, n.id, [crowd], n.organiser)

  expect(result.roomId).toBe(n.roomId)
  expect(result.left[kind]).toBe(1)
})

/** One row of each kind the reset clears by event: RSVP, favourite, rating, match preference, presence, check-in. */
async function everyKind(n: { id: string; occurrenceId: string }, userId: string) {
  const row = { event_id: n.id, user_id: userId }
  await db.event_rsvps.create({ data: { ...row, status: "going" } })
  await db.event_favorites.create({ data: row })
  await db.event_ratings.create({ data: { ...row, rating: 4 } })
  await db.event_match_preferences.create({ data: { ...row, intent: ["friendship"] } })
  await db.presence_sessions.create({ data: { ...row, occurrence_id: n.occurrenceId, arrived_at: new Date() } })
  await db.event_check_ins.create({ data: { ...row, occurrence_id: n.occurrenceId, status: "checked_in", check_in_time: new Date() } })
}

const everyKindOf = (eventId: string, userIds: string[]) => {
  const where = { event_id: eventId, user_id: { in: userIds } }
  return Promise.all([
    db.event_rsvps.findMany({ where }),
    db.event_favorites.findMany({ where }),
    db.event_ratings.findMany({ where }),
    db.event_match_preferences.findMany({ where }),
    db.presence_sessions.findMany({ where }),
    db.event_check_ins.findMany({ where }),
  ])
}

it("clears every row older seeds wrote as a staff account on this night, by exact address, and nobody else's", async () => {
  const n = await night()
  const otherNight = await night()
  const staff: string[] = []
  for (const email of STAFF) {
    const id = testId("reset_staff")
    await db.user.create({ data: { id, email, name: "Staff" } })
    users.push(id)
    staff.push(id)
    await everyKind(n, id)
    // In the QA set too, or the room below would be kept as one a real person is in.
    await db.chat_messages.create({ data: { chat_group_id: n.roomId, user_id: id, content: "hi", type: "text" } })
  }
  await db.event_rsvps.create({ data: { event_id: otherNight.id, user_id: staff[0], status: "going" } })
  // A real person on the same mail domain: the list is addresses, never a pattern.
  const guest = testId("reset_guest_same_domain")
  await db.user.create({ data: { id: guest, email: `${guest}@example.com`, name: "Guest" } })
  users.push(guest)
  await everyKind(n, guest)
  const before = await everyKindOf(n.id, [guest])

  const result = await resetSeededSocial(db, n.id, [], n.organiser)

  expect((await everyKindOf(n.id, staff)).map((rows) => rows.length)).toEqual([0, 0, 0, 0, 0, 0])
  expect(await everyKindOf(n.id, [guest])).toEqual(before)
  expect(await db.event_rsvps.count({ where: { event_id: otherNight.id, user_id: staff[0] } })).toBe(1)
  expect(result).toEqual({ roomId: null, left: { rsvps: 1, going: 1, checkIns: 1, members: 0, messages: 0 } })
})

it("keeps what a staff account wrote, and counts it as a real person's, when a local database has no list", async () => {
  const n = await night()
  const id = testId("reset_staff_unnamed")
  const email = `${id}@example.com`
  await db.user.create({ data: { id, email, name: "Staff" } })
  users.push(id)
  await attend(n, id, "Old Otter")
  const before = await rowsOf(n.id, n.roomId, id)

  delete process.env.STAFF_ACCOUNT_EMAILS
  const unnamed = await resetSeededSocial(db, n.id, [], n.organiser)

  expect(await rowsOf(n.id, n.roomId, id)).toEqual(before)
  expect(unnamed).toEqual({ roomId: n.roomId, left: { rsvps: 1, going: 1, checkIns: 1, members: 1, messages: 1 } })

  // The same night once the list names the account.
  process.env.STAFF_ACCOUNT_EMAILS = email
  const named = await resetSeededSocial(db, n.id, [], n.organiser)

  expect((await rowsOf(n.id, n.roomId, id)).flat()).toEqual([])
  expect(named).toEqual({ roomId: null, left: { rsvps: 0, going: 0, checkIns: 0, members: 0, messages: 0 } })
})
