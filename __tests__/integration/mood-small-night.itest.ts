import { buildFeedbackDigest } from "@/lib/feedback-digest"
import { sweepSentiment } from "@/lib/sentiment-sweeper"

import { cleanup, closeDb, db, makeEvent, makeUser, testId } from "./helpers"

/**
 * SCRUM-1546 (D-066), the sweeper's half, moved down from e2e/mood-small-night.spec.ts (SCRUM-1589): three nights'
 * room lines labelled by the real sweeper with no model key, as on CI's server, and the digest each night reads.
 *
 * What each row says is which path a line took. A small room's chatter is escalated and, with no model, settled by the
 * word list's fallback (`lexicon`, 0.3); a word-list hit settles at 0.7; a room of 50 or more keeps the shortcut
 * (`lexicon`, 0.8). The page that draws these is e2e/mood-small-night.spec.ts, which writes the rows itself.
 */

const users: string[] = []
const events: string[] = []
const savedKey = process.env.OPENAI_API_KEY
/** Enough passes for three rooms of 95 lines in all, beside whatever else a shared database holds in the window. */
const MAX_PASSES = 20

beforeAll(() => {
  delete process.env.OPENAI_API_KEY
})

afterAll(async () => {
  if (savedKey !== undefined) process.env.OPENAI_API_KEY = savedKey
  await db.event_feedback.deleteMany({ where: { event_id: { in: events } } })
  await db.chat_polls.deleteMany({ where: { message: { chat_group: { event_id: { in: events } } } } })
  await cleanup(users, events)
  await closeDb()
})

type Night = { eventId: string; room: string; members: string[] }

async function night(size: number): Promise<Night> {
  const host = await makeUser(testId("mood-host"), "organizer")
  users.push(host)
  const eventId = await makeEvent(host)
  events.push(eventId)
  const room = (await db.chat_groups.create({ data: { event_id: eventId, name: "room" }, select: { id: true } })).id
  const members: string[] = []
  for (let i = 0; i < size; i++) {
    const id = await makeUser(testId(`mood-m${i}`))
    users.push(id)
    members.push(id)
    await db.chat_group_members.create({ data: { chat_group_id: room, user_id: id, anonymous_name: `Pseudo ${i}` } })
  }
  return { eventId, room, members }
}

/** In one statement, so no pass sees a big room half written. */
const said = (n: Night, people: string[], count: number, content: string) =>
  db.chat_messages.createMany({
    data: Array.from({ length: count }, (_, i) => ({ chat_group_id: n.room, user_id: people[i % people.length], content, type: "text" as const })),
  })

const labelled = (n: Night) => db.event_feedback.count({ where: { event_id: n.eventId } })

/** Source, sentiment, category and topic ("-" for none) per line: the labels e2e/mood-small-night.spec.ts writes by hand. */
async function readBack(n: Night) {
  const rows = await db.event_feedback.findMany({ where: { event_id: n.eventId }, select: { source: true, sentiment: true, category: true, topic: true, confidence: true } })
  const tally = (key: (r: (typeof rows)[number]) => string) =>
    Object.fromEntries([...new Set(rows.map(key))].sort().map((k) => [k, rows.filter((r) => key(r) === k).length]))
  return { bySentiment: tally((r) => `${r.source} ${r.sentiment} ${r.category} ${r.topic ?? "-"}`), byConfidence: tally((r) => String(r.confidence)) }
}

const digestOf = async (n: Night) =>
  buildFeedbackDigest(
    await db.events.findUniqueOrThrow({ where: { id: n.eventId }, select: { id: true, title: true, end_time: true, timezone: true } }),
    "host",
    null
  )

describe("the mood at a small night, labelled by the sweeper with no model key", () => {
  let small: Night
  let bar: Night
  let big: Night

  beforeAll(async () => {
    small = await night(14)
    await said(small, small.members.slice(0, 10), 10, "anyone getting there early?")
    // A closed poll with six votes: its results are out, so its votes count.
    const pollMessage = await db.chat_messages.create({ data: { chat_group_id: small.room, user_id: small.members[0], content: "which set next?", type: "poll" } })
    const poll = await db.chat_polls.create({ data: { message_id: pollMessage.id, question: "which set next?", closes_at: new Date(Date.now() - 30 * 60_000) } })
    const options = await Promise.all([0, 1].map((position) => db.chat_poll_options.create({ data: { poll_id: poll.id, label: `option ${position}`, position } })))
    for (const [i, voter] of small.members.slice(0, 6).entries()) {
      await db.chat_poll_votes.create({ data: { poll_id: poll.id, option_id: options[i % 2].id, user_id: voter } })
    }

    bar = await night(14)
    await said(bar, bar.members.slice(0, 6), 14, "the sound was incredible")
    await said(bar, bar.members.slice(0, 6), 8, "anyone getting there early?")
    await said(bar, bar.members.slice(0, 6), 8, "the queue at the door was terrible")

    big = await night(6)
    await said(big, big.members, 55, "anyone getting there early?")

    for (let pass = 0; pass < MAX_PASSES; pass++) {
      if ((await labelled(small)) === 10 && (await labelled(bar)) === 30 && (await labelled(big)) === 55) break
      await sweepSentiment()
    }
    // Here, not as a puzzling tally below: the sweeper did not reach every line in MAX_PASSES.
    expect([await labelled(small), await labelled(bar), await labelled(big)]).toEqual([10, 30, 55])
  }, 120_000)

  it("settles a small room's chatter on the word list's fallback, escalated: lexicon neutral at 0.3", async () => {
    expect(await readBack(small)).toEqual({ bySentiment: { "lexicon neutral other -": 10 }, byConfidence: { "0.3": 10 } })
  })

  it("escalates a 30-line room's chatter (0.3) and settles its praise and complaints on the word list (0.7)", async () => {
    expect(await readBack(bar)).toEqual({
      bySentiment: { "lexicon negative entry_queue -": 8, "lexicon neutral other -": 8, "lexicon positive sound_av -": 14 },
      byConfidence: { "0.3": 8, "0.7": 22 },
    })
  })

  it("keeps the shortcut in a room of 55: no call was due (0.8)", async () => {
    expect((await readBack(big)).byConfidence).toEqual({ "0.8": 55 })
  })

  it("reads no mood from 10 lines by 10 people, and says who wrote and voted", async () => {
    const digest = await digestOf(small)
    expect(digest.moodRead).toBe(false)
    expect(digest.activity).toEqual({ writers: 10, pollVotes: 6 })
  })

  it("reads the mood of 30 lines by 6 people: 14, 8, 8", async () => {
    const digest = await digestOf(bar)
    expect(digest.moodRead).toBe(true)
    expect(digest.counts).toEqual({ positive: 14, neutral: 8, negative: 8 })
  })
})
