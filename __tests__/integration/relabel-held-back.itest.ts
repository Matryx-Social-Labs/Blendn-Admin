/*
 * Correcting a label is not a way to count a held-back category (SCRUM-1494, SCRUM-1441 item 3).
 *
 * A host corrects a quote's label (`correctFeedbackLabel`). Moved one at a time into a category the host reads as
 * "<5", rows would flip it to a number, or step the negatives' band (D-012) at a multiple of five: the moves needed
 * are the held count. So a correction goes through only when it leaves every held-back category, on the Feedback tab
 * and on the Live tab, exactly as it was, and the host could have worked out everything that changes. Anything else
 * is refused with the words of any refused correction, and both are audited. On real rows, read back from the tables.
 */
let session: { user: { id: string; role: "organizer" } } | null = null
jest.mock("@/lib/auth", () => ({ getAuth: async () => (session ? { ...session, user: { signedInAt: Date.now(), ...session.user } } : null) }))
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }))

import { Prisma, type feedback_sentiment, type issue_category } from "@prisma/client"

import { correctFeedbackLabel } from "@/app/dashboard/events/[id]/feedback/actions"
import { buildFeedbackDigest } from "@/lib/feedback-digest"
import { readLiveSnapshot } from "@/lib/live-snapshot"
import { cleanup, closeDb, db, makeEvent, makeUser, testId } from "./helpers"

const HOUR = 3_600_000
const users: string[] = []
const events: string[] = []
const orgs: string[] = []

afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { user_id: { in: users } } })
  await db.event_feedback.deleteMany({ where: { event_id: { in: events } } })
  await db.chat_messages.deleteMany({ where: { chat_group: { event_id: { in: events } } } })
  await db.chat_group_members.deleteMany({ where: { chat_group: { event_id: { in: events } } } })
  await db.chat_groups.deleteMany({ where: { event_id: { in: events } } })
  await cleanup(users, events)
  await db.organisation_members.deleteMany({ where: { org_id: { in: orgs } } })
  await db.organisations.deleteMany({ where: { id: { in: orgs } } })
  await closeDb()
})

/**
 * A night of 14: entry_queue 3 from 3 people (held), crowding 2 each from 5 (shown, 10), other 1 each from 5 (shown,
 * 5), and six praise lines labelled `other` from six more people: quotable, because `other` is shown, and the rows a
 * host would move. `old` dates every row two hours back, out of the Live tab's 30 minutes.
 */
async function night({ old = false } = {}) {
  const tag = testId("rl").slice(-8)
  const host = await makeUser(`rl-host-${tag}`, "organizer")
  users.push(host)
  const org = (await db.organisations.create({ data: { kind: "company", display_name: `Relabel ${tag}`, status: "verified" } })).id
  orgs.push(org)
  await db.organisation_members.create({ data: { org_id: org, user_id: host, role: "owner" } })
  const eventId = await makeEvent(host)
  events.push(eventId)
  await db.events.update({ where: { id: eventId }, data: { organizer_org_id: org } })
  const roomId = (await db.chat_groups.create({ data: { event_id: eventId, name: "room" }, select: { id: true } })).id
  const people: string[] = []
  for (let i = 0; i < 14; i++) {
    const id = await makeUser(`rl-${tag}-${i}`)
    users.push(id)
    people.push(id)
    await db.chat_group_members.create({ data: { chat_group_id: roomId, user_id: id, anonymous_name: `Pseudo ${tag} ${i}` } })
  }
  const at = new Date(Date.now() - (old ? 2 * HOUR : 0))
  const says = async (who: string, sentiment: feedback_sentiment, category: issue_category) => {
    const message = await db.chat_messages.create({ data: { chat_group_id: roomId, user_id: who, content: `${sentiment} ${category}`, created_at: at } })
    const row = await db.event_feedback.create({ data: { event_id: eventId, message_id: message.id, sentiment, category, confidence: 0.9, source: "lexicon", created_at: at } })
    return row.id
  }
  for (const who of people.slice(0, 3)) await says(who, "negative", "entry_queue")
  const crowding: string[] = []
  for (const who of people.slice(3, 8)) crowding.push(await says(who, "negative", "crowding"), await says(who, "negative", "crowding"))
  const other: string[] = []
  for (const who of people.slice(3, 8)) other.push(await says(who, "negative", "other"))
  const praise: string[] = []
  for (const who of people.slice(8, 14)) praise.push(await says(who, "positive", "other"))
  session = { user: { id: host, role: "organizer" } }
  return { eventId, host, crowding, other, praise, people, says }
}

const eventRow = (id: string) => db.events.findUniqueOrThrow({ where: { id }, select: { id: true, title: true, end_time: true, timezone: true } })
/** What the host reads: the Feedback tab's categories and negatives, and the Live tab's. */
async function hostSees(eventId: string) {
  const digest = await buildFeedbackDigest(await eventRow(eventId), "host", null)
  const live = (await readLiveSnapshot(eventId, undefined))!.snapshot
  return { feedback: { categories: digest.categories, negative: digest.counts.negative }, live: { categories: live.categories, negative: live.sentiment.negative } }
}
const label = (id: string) => db.event_feedback.findUniqueOrThrow({ where: { id }, select: { sentiment: true, category: true, source: true } })
const audited = (resourceId: string) =>
  db.audit_logs.findMany({ where: { resource_id: resourceId }, select: { action: true, details: true }, orderBy: { created_at: "asc" } })
const tries = (id: string, sentiment: feedback_sentiment, category: issue_category) => correctFeedbackLabel(id, sentiment, category)

describe("moving rows into a held category", () => {
  it("never turns it into a number: every move is refused, the rows stay as they were, and each attempt is audited", async () => {
    const { eventId, praise } = await night()
    const before = await hostSees(eventId)
    expect(before.feedback.categories.find((c) => c.category === "entry_queue")).toEqual({ category: "entry_queue", count: null, suppressed: true })

    for (const id of praise) {
      await expect(tries(id, "negative", "entry_queue")).rejects.toThrow("Could not correct the label")
      expect(await label(id)).toEqual({ sentiment: "positive", category: "other", source: "lexicon" })
      expect(await audited(id)).toEqual([{ action: "feedback.label_correction_refused", details: { sentiment: "negative", category: "entry_queue" } }])
    }
    // Six moves from six people would have taken it past five people: it reads as it did, on both tabs.
    expect(await hostSees(eventId)).toEqual(before)
  })

  it("refuses a move from a shown category into it, the same way", async () => {
    const { eventId, crowding } = await night()
    await expect(tries(crowding[0], "negative", "entry_queue")).rejects.toThrow("Could not correct the label")
    expect(await label(crowding[0])).toEqual({ sentiment: "negative", category: "crowding", source: "lexicon" })
    expect((await hostSees(eventId)).feedback.categories.find((c) => c.category === "crowding")?.count).toBe(10)
  })
})

describe("a move that would hold back a second category", () => {
  // With two held, the negatives are exact again (D-012), and a host who made the new one knows its count.
  it("is refused into a category nobody raised", async () => {
    const { praise } = await night()
    await expect(tries(praise[0], "negative", "facilities")).rejects.toThrow("Could not correct the label")
    expect(await label(praise[0])).toEqual({ sentiment: "positive", category: "other", source: "lexicon" })
  })

  it("is refused out of a shown category it would take under the floor, by category or by mood alone", async () => {
    const { other } = await night()
    // `other` is five people, one each: any one of them moved out leaves four.
    await expect(tries(other[0], "negative", "crowding")).rejects.toThrow("Could not correct the label")
    await expect(tries(other[0], "positive", "other")).rejects.toThrow("Could not correct the label")
    expect(await label(other[0])).toEqual({ sentiment: "negative", category: "other", source: "lexicon" })
  })
})

describe("a correction the host can account for", () => {
  it("goes through between shown categories, and is audited", async () => {
    const { eventId, crowding } = await night()
    const before = await hostSees(eventId)
    await tries(crowding[0], "negative", "other")
    expect(await label(crowding[0])).toEqual({ sentiment: "negative", category: "other", source: "human" })
    expect(await audited(crowding[0])).toEqual([{ action: "feedback.label_corrected", details: { sentiment: "negative", category: "other" } }])
    const after = await hostSees(eventId)
    const count = (s: typeof after, name: string) => s.feedback.categories.find((c) => c.category === name)?.count
    expect([count(after, "crowding"), count(after, "other")]).toEqual([9, 6])
    // The held one and the band beside it do not move.
    expect(after.feedback.negative).toEqual(before.feedback.negative)
    expect(after.feedback.categories.find((c) => c.category === "entry_queue")).toEqual(before.feedback.categories.find((c) => c.category === "entry_queue"))
  })

  it("goes through for a mood that counts in no category", async () => {
    const { praise } = await night()
    await tries(praise[0], "neutral", "other")
    expect(await label(praise[0])).toEqual({ sentiment: "neutral", category: "other", source: "human" })
  })
})

describe("the Live tab's 30 minutes", () => {
  it("refuses a recent row the Live tab would hold back, and lets an older one through", async () => {
    const { eventId, crowding } = await night({ old: true })
    // Nothing on the Live tab: every row is two hours old. A fresh one moved into crowding (shown at 10 on the night)
    // would be crowding 1 from 1 person on the Live tab: held there, beside nothing else.
    const fresh = await db.event_feedback.update({ where: { id: crowding[1] }, data: { created_at: new Date() }, select: { id: true } })
    expect((await hostSees(eventId)).live.categories).toEqual([{ category: "crowding", count: null, suppressed: true }])
    await expect(tries(fresh.id, "negative", "other")).rejects.toThrow("Could not correct the label")
    await tries(crowding[0], "negative", "other")
    expect(await label(crowding[0])).toEqual({ sentiment: "negative", category: "other", source: "human" })
  })
})

describe("two corrections at once", () => {
  it("are judged one after the other: each allowed alone, only one goes through together", async () => {
    const { other, people, says } = await night()
    // `other` at six people, one each: one moved out leaves five (shown), two leave four (held).
    await says(people[8], "negative", "other")
    const settled = await Promise.allSettled([tries(other[0], "negative", "crowding"), tries(other[1], "negative", "crowding")])
    expect(settled.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"])
    expect(settled.find((r) => r.status === "rejected")).toMatchObject({ reason: expect.objectContaining({ message: "Could not correct the label" }) })
    const actions = (await Promise.all([audited(other[0]), audited(other[1])])).flat().map((a) => a.action).sort()
    expect(actions).toEqual(["feedback.label_corrected", "feedback.label_correction_refused"])
  })
})

describe("after the purge has frozen the people", () => {
  it("judges a move on the frozen contributors, as the Feedback tab reads them", async () => {
    const { eventId, other, praise } = await night()
    // Crowding has five people on the rows but four frozen: held, on the page and to the check. A tally frozen before
    // the largest share was recorded (`top_messages` null) reads without it.
    await db.event_feedback_tallies.create({ data: { event_id: eventId, population: 14, contributors: { entry_queue: 3, crowding: 4, other: 5 }, top_messages: Prisma.DbNull } })
    expect((await hostSees(eventId)).feedback.categories.find((c) => c.category === "crowding")).toEqual({ category: "crowding", count: null, suppressed: true })
    await expect(tries(other[0], "negative", "crowding")).rejects.toThrow("Could not correct the label")
    await tries(praise[0], "neutral", "other")
    expect(await label(praise[0])).toEqual({ sentiment: "neutral", category: "other", source: "human" })
  })
})

describe("a safety report in a calm mood", () => {
  it("counts in its category whatever the mood, so a move into it while held is refused", async () => {
    const { eventId, praise, people, says } = await night()
    await says(people[8], "neutral", "safety_conduct")
    await says(people[9], "neutral", "safety_conduct")
    expect((await hostSees(eventId)).feedback.categories.find((c) => c.category === "safety_conduct")).toEqual({ category: "safety_conduct", count: null, suppressed: true })
    await expect(tries(praise[2], "neutral", "safety_conduct")).rejects.toThrow("Could not correct the label")
    expect(await label(praise[2])).toEqual({ sentiment: "positive", category: "other", source: "lexicon" })
  })
})

describe("the action's own doors", () => {
  it("refuses a label outside the taxonomy in the same words, and writes nothing", async () => {
    const { praise } = await night()
    await expect(tries(praise[0], "furious" as never, "other")).rejects.toThrow("Could not correct the label")
    await expect(tries(praise[0], "negative", "parking" as never)).rejects.toThrow("Could not correct the label")
    expect(await label(praise[0])).toEqual({ sentiment: "positive", category: "other", source: "lexicon" })
    expect(await audited(praise[0])).toEqual([])
    await expect(tries("not-a-row", "neutral", "other")).rejects.toThrow("Feedback not found")
  })

  it("refuses the host's staff, who are shown the venue's view with no quote, as it refuses anybody without canEdit", async () => {
    const { praise } = await night()
    const org = (await db.organisation_members.findFirstOrThrow({ where: { user_id: session!.user.id }, select: { org_id: true } })).org_id
    const staff = await makeUser(testId("rl-staff"), "organizer")
    users.push(staff)
    await db.organisation_members.create({ data: { org_id: org, user_id: staff, role: "staff" } })
    session = { user: { id: staff, role: "organizer" } }
    await expect(tries(praise[0], "neutral", "other")).rejects.toThrow("Not authorised to correct this label")
    expect(await label(praise[0])).toEqual({ sentiment: "positive", category: "other", source: "lexicon" })
    expect(await audited(praise[0])).toEqual([])
  })

  it("refuses an organizer of another organisation before anything is judged or audited", async () => {
    const { praise } = await night()
    const stranger = await makeUser(testId("rl-stranger"), "organizer")
    users.push(stranger)
    session = { user: { id: stranger, role: "organizer" } }
    await expect(tries(praise[0], "neutral", "other")).rejects.toThrow("Not authorised to correct this label")
    expect(await label(praise[0])).toEqual({ sentiment: "positive", category: "other", source: "lexicon" })
    expect(await audited(praise[0])).toEqual([])
  })
})
