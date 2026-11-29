import { buildFeedbackDigest } from "@/lib/feedback-digest"

import { cleanup, closeDb, db, makeEvent, makeUser } from "./helpers"

/**
 * D-066 (SCRUM-1546) against Postgres: what a host sees beside a small night's mood. Poll votes count only on polls
 * whose results are out (closed, or open with results shown), the polls' own reveal rule; a running total of a hidden
 * poll would show each vote land. People writing are the room's authors. A venue is given neither.
 */

const users: string[] = []
const events: string[] = []

afterAll(async () => {
  await db.event_feedback.deleteMany({ where: { event_id: { in: events } } })
  await cleanup(users, events)
  await closeDb()
})

it("counts votes on revealed polls only, and the room's writers, for a host; nothing for a venue", async () => {
  const host = await makeUser("mood-host", "organizer")
  users.push(host)
  const eventId = await makeEvent(host)
  events.push(eventId)
  const room = (await db.chat_groups.create({ data: { event_id: eventId, name: "room" } })).id
  const people = await Promise.all(Array.from({ length: 6 }, (_, i) => makeUser(`mood-guest${i}`)))
  users.push(...people)

  // Six people write one line each, labelled: under the floor (6 messages).
  for (const user_id of people) {
    const m = await db.chat_messages.create({ data: { chat_group_id: room, user_id, content: "here now", type: "text" } })
    await db.event_feedback.create({ data: { event_id: eventId, message_id: m.id, sentiment: "neutral", category: "other", confidence: 0.3, source: "lexicon" } })
  }

  /** A poll with `voters` votes; results out when closed or `visible`. */
  const poll = async (voters: string[], o: { closed?: boolean; visible?: boolean }) => {
    const m = await db.chat_messages.create({ data: { chat_group_id: room, user_id: host, content: "poll", type: "poll" } })
    const p = await db.chat_polls.create({
      data: { message_id: m.id, question: "poll", results_visible: o.visible ?? false, closes_at: o.closed ? new Date(Date.now() - 60_000) : new Date(Date.now() + 3_600_000) },
    })
    const option = await db.chat_poll_options.create({ data: { poll_id: p.id, label: "a", position: 0 } })
    for (const user_id of voters) await db.chat_poll_votes.create({ data: { poll_id: p.id, option_id: option.id, user_id } })
  }
  await poll(people.slice(0, 4), { closed: true })
  await poll(people.slice(0, 2), { visible: true })
  // Open and hidden: its three votes are no one's to count yet.
  await poll(people.slice(0, 3), {})

  const event = await db.events.findUniqueOrThrow({ where: { id: eventId }, select: { id: true, title: true, end_time: true, timezone: true } })
  const hostView = await buildFeedbackDigest(event, "host", null)
  expect(hostView.moodRead).toBe(false)
  expect(hostView.activity).toEqual({ writers: 6, pollVotes: 6 })

  const venueView = await buildFeedbackDigest(event, "venue", null)
  expect(venueView.activity).toBeNull()
})
