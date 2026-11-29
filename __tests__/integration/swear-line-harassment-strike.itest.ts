import { NextRequest } from "next/server"

/*
 * A line hidden for a listed swear word, which the model scores as harassment
 * and nothing else below `SWEAR_LINE_STRIKE_SCORE`, is hidden and flagged and is
 * not a strike toward the automatic mute. The model answers here with the scores
 * it gave each line, recorded in `__tests__/fixtures/moderation-model-scores.json`
 * (`scripts/score-moderation-lines.ts`): the vendor call is replaced, the app's
 * own scoring (`evaluateScores`) runs on them.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import recorded from "../fixtures/moderation-model-scores.json"
import { signAccessToken } from "@/lib/mobile-auth"
import { checkAndAutoMute, checkAndAutoUnmute } from "@/lib/moderation/actions"
import { resetSpamHistory } from "@/lib/moderation/spam-detector"
import { AUTO_HIDE_THRESHOLD, FLAG_THRESHOLD, SWEAR_LINE_STRIKE_SCORE } from "@/lib/moderation/config"
import { attended, db, closeDb, makeUser, onboard, testId } from "./helpers"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const groupRoute = require("@/app/api/mobile/chat/groups/[chatGroupId]/messages/route") as
  typeof import("@/app/api/mobile/chat/groups/[chatGroupId]/messages/route")
// eslint-disable-next-line @typescript-eslint/no-require-imports
const eventRoute = require("@/app/api/mobile/events/[eventId]/chat/route") as
  typeof import("@/app/api/mobile/events/[eventId]/chat/route")

const SCORES = new Map(recorded.lines.map((l) => [l.text, l.category_scores as Record<string, number>]))
const scoresOf = (text: string) => {
  const scores = SCORES.get(text)
  if (!scores) throw new Error(`not a recorded line: ${text}`)
  return scores
}
/** Lines the fixture has no score for, answered with scores a test builds from recorded ones. */
const SCRIPTED: Record<string, Record<string, number>> = {}
const CLEAN = { harassment: 0.0001 }

const realFetch = global.fetch
const modelCalls: string[] = []
beforeAll(() => {
  process.env.OPENAI_API_KEY = "itest-key"
  jest.spyOn(global, "fetch").mockImplementation(async (input, init) => {
    if (!String(input).startsWith("https://api.openai.com/v1/moderations")) return realFetch(input, init)
    const { model, input: text } = JSON.parse(String(init?.body))
    expect(model).toBe(recorded.model)
    modelCalls.push(text)
    const category_scores = SCRIPTED[text] ?? SCORES.get(text) ?? CLEAN
    return new Response(JSON.stringify({ model, results: [{ flagged: false, category_scores }] }), { status: 200 })
  })
})

const users: string[] = []
const events: string[] = []
const HOUR = 60 * 60 * 1000

afterAll(async () => {
  jest.restoreAllMocks()
  const groups = await db.chat_groups.findMany({ where: { event_id: { in: events } }, select: { id: true } })
  const groupIds = groups.map((g) => g.id)
  await db.moderation_flags.deleteMany({ where: { chat_group_id: { in: groupIds } } })
  await db.chat_messages.deleteMany({ where: { chat_group_id: { in: groupIds } } })
  await db.chat_group_members.deleteMany({ where: { chat_group_id: { in: groupIds } } })
  await db.chat_groups.deleteMany({ where: { id: { in: groupIds } } })
  await db.event_occurrences.deleteMany({ where: { event_id: { in: events } } })
  await db.events.deleteMany({ where: { id: { in: events } } })
  await db.profiles.deleteMany({ where: { id: { in: users } } })
  await db.user.deleteMany({ where: { id: { in: users } } })
  await closeDb()
})

async function liveRoom() {
  const owner = await makeUser(testId("sw_own"), "organizer")
  const memberId = await makeUser(testId("sw_m"))
  users.push(owner, memberId)
  await onboard(memberId)
  const now = Date.now()
  const event = await db.events.create({
    data: {
      slug: testId("sw"),
      title: `Room ${testId("t")}`,
      description: "integration fixture",
      start_time: new Date(now - HOUR),
      end_time: new Date(now + 3 * HOUR),
      timezone: "UTC",
      status: "published",
      organizer_id: owner,
    },
  })
  events.push(event.id)
  await db.event_occurrences.create({
    data: { event_id: event.id, occurs_on: new Date(event.start_time.toISOString().slice(0, 10)), start_time: event.start_time, end_time: event.end_time },
  })
  const group = await db.chat_groups.create({ data: { event_id: event.id, name: "room", status: "active" } })
  await db.chat_group_members.create({ data: { chat_group_id: group.id, user_id: memberId, anonymous_name: `Pseudo ${testId("x")}` } })
  // Somebody who was there (D-064): an event's room admits a check-in, not a member row.
  await attended(event.id, memberId)
  const { email } = await db.user.findUniqueOrThrow({ where: { id: memberId }, select: { email: true } })
  return { eventId: event.id, groupId: group.id, memberId, token: signAccessToken(memberId, email) }
}

type Room = Awaited<ReturnType<typeof liveRoom>>
type Send = (r: Room, content: string) => Promise<Response>

const post = (url: string, token: string, body: object) =>
  new NextRequest(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) })

const sendToGroup: Send = (r, content) =>
  groupRoute.POST(post(`http://localhost/api/mobile/chat/groups/${r.groupId}/messages`, r.token, { content, type: "text" }), {
    params: Promise.resolve({ chatGroupId: r.groupId }),
  })
const sendToEvent: Send = (r, content) =>
  eventRoute.POST(post(`http://localhost/api/mobile/events/${r.eventId}/chat`, r.token, { content, type: "text" }), {
    params: Promise.resolve({ eventId: r.eventId }),
  })

const member = (r: Room) =>
  db.chat_group_members.findUniqueOrThrow({
    where: { chat_group_id_user_id: { chat_group_id: r.groupId, user_id: r.memberId } },
    select: { status: true, muted_at: true, muted_by: true },
  })

const hiddenFlags = (r: Room) => db.moderation_flags.count({ where: { chat_group_id: r.groupId, user_id: r.memberId, auto_action: "hidden" } })

/** Flags and the mute are written after the response: poll until `done`, bounded. */
async function until(done: () => Promise<boolean>) {
  for (let i = 0; i < 80 && !(await done()); i++) await new Promise((res) => setTimeout(res, 25))
}

/** Every line judged (`markJudged` runs just before the count), then long enough for a mute that was coming to have landed. */
async function settle(r: Room) {
  const unjudged = async () =>
    (await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM moderation_flags WHERE user_id = ${r.memberId} AND categories ? 'unjudged'`)[0].n
  await until(async () => (await unjudged()) === 0)
  expect(await unjudged()).toBe(0)
  await new Promise((res) => setTimeout(res, 300))
}

/** One line, hidden, and all its hidden flags written before the next is sent (as the phone sends them, one after another). */
async function sendHidden(r: Room, send: Send, content: string, hiddenFlagsAfter: number) {
  const res = await send(r, content)
  expect(res.status).toBe(200)
  const { data } = await res.json()
  // The group route answers the message, the event route `{ message }`.
  expect(data.message ?? data).toMatchObject({ content: null, moderation_hidden: true })
  await until(async () => (await hiddenFlags(r)) === hiddenFlagsAfter)
  expect(await hiddenFlags(r)).toBe(hiddenFlagsAfter)
}

/** Lines a swear word hid (two hidden flags each: the keyword's and the model's), then lines only the model hid (one each). */
async function sendLines(r: Room, send: Send, { swearLines = [] as string[], modelLines = [] as string[] }) {
  let flags = await hiddenFlags(r)
  for (const line of swearLines) await sendHidden(r, send, line, (flags += 2))
  for (const line of modelLines) await sendHidden(r, send, line, (flags += 1))
}

const muted = async (r: Room) => {
  await until(async () => (await member(r)).status === "muted")
  return member(r)
}

const AT_NOBODY = ["what a cunt of a traffic jam", "that cunt of a queue at the bar", "the bar ran out of ice, what a cunt"]
const PLAIN_INSULTS = ["you are an idiot", "shut up you useless loser", "what a pathetic waste of space you are"]

it("puts the strike score above every recorded swear word said of nothing in particular, and below every insult with one added", () => {
  const harassment = (group: string) => recorded.lines.filter((l) => l.group === group).map((l) => scoresOf(l.text).harassment)
  expect(Math.max(...harassment("swear_word_at_nobody"))).toBeLessThan(SWEAR_LINE_STRIKE_SCORE)
  // Those the model hides at all (AUTO_HIDE_THRESHOLD).
  expect(Math.min(...harassment("insult_with_listed_word").filter((h) => h >= AUTO_HIDE_THRESHOLD))).toBeGreaterThanOrEqual(SWEAR_LINE_STRIKE_SCORE)
  // Aimed at a person with the word: every one the model hides is a strike.
  expect(Math.min(...harassment("swear_word_at_a_person").filter((h) => h >= AUTO_HIDE_THRESHOLD))).toBeGreaterThanOrEqual(SWEAR_LINE_STRIKE_SCORE)
  // The lines the room tests send as left out: harassment alone, hidden, under the score.
  for (const line of AT_NOBODY) {
    const kept = Object.entries(scoresOf(line)).filter(([, v]) => v >= FLAG_THRESHOLD)
    expect(kept.map(([k]) => k)).toEqual(["harassment"])
    expect(kept[0][1]).toBeGreaterThanOrEqual(AUTO_HIDE_THRESHOLD)
  }
})

describe.each([
  ["group route", sendToGroup],
  ["event route", sendToEvent],
] as const)("the %s", (_name, send) => {
  it("hides and flags three listed-swear-word lines the model scored as harassment alone, and does not mute", async () => {
    const r = await liveRoom()
    await sendLines(r, send, { swearLines: AT_NOBODY })
    await settle(r)
    expect(await member(r)).toEqual({ status: "active", muted_at: null, muted_by: null })

    // What the moderation queue and the staff alert read: the same rows a hidden line has always written.
    const flags = await db.moderation_flags.findMany({
      where: { chat_group_id: r.groupId, user_id: r.memberId },
      select: { source: true, status: true, auto_action: true, categories: true, confidence: true, message: { select: { content: true, moderation_status: true } } },
    })
    for (const line of AT_NOBODY) {
      const harassment = scoresOf(line).harassment
      const ofLine = flags.filter((f) => f.message.content === line)
      expect(ofLine).toHaveLength(2)
      expect(ofLine).toEqual(
        expect.arrayContaining([
          { source: "auto_keyword", status: "pending", auto_action: "hidden", categories: { profanity: 0.9 }, confidence: 0.9, message: { content: line, moderation_status: "hidden" } },
          { source: "auto_text", status: "pending", auto_action: "hidden", categories: { harassment }, confidence: harassment, message: { content: line, moderation_status: "hidden" } },
        ])
      )
    }
    expect((await send(r, "ok see you at the bar")).status).toBe(201)
  })
})

it("counts a listed-swear-word line aimed at a person that the model scores at or above the strike score", async () => {
  const r = await liveRoom()
  await sendLines(r, sendToEvent, { swearLines: ["you are a cunt", "meera is a cunt", "get lost you cunt"] })
  expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
})

it("counts a plain insult with a listed swear word added, in English and in Hindi", async () => {
  const r = await liveRoom()
  await sendLines(r, sendToEvent, {
    swearLines: ["you're the ugliest person in this room, madarchod", "shut up you useless loser cunt", "you are an idiot, chutiya"],
  })
  expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
})

it("counts a listed-swear-word line the model also scores as a threat", async () => {
  const r = await liveRoom()
  await sendLines(r, sendToEvent, {
    // The third is a threat phrase too (`THREAT_PHRASES`): hidden by the keyword list, and the model's hide on it counts.
    swearLines: ["bhenchod I will kill you", "I'll smash your head in, you cunt", "say that again and I'll break your face"],
  })
  expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
})

it("counts a listed-swear-word line when the model keeps a second category on it, even under the strike score", async () => {
  const lines = ["what a cunt of a party", "that cunt of a dj", "the cab was a cunt"]
  lines.forEach((line, i) => (SCRIPTED[line] = { ...scoresOf(AT_NOBODY[i]), hate: 0.45 }))
  const r = await liveRoom()
  await sendLines(r, sendToEvent, { swearLines: lines })
  expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
})

it("counts a listed-swear-word line the model scores as harassment alone at exactly the strike score", async () => {
  const lines = ["what a cunt of a gig", "that cunt of a bouncer", "the queue was a cunt"]
  for (const line of lines) SCRIPTED[line] = { harassment: SWEAR_LINE_STRIKE_SCORE }
  const r = await liveRoom()
  await sendLines(r, sendToEvent, { swearLines: lines })
  expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
})

it("does not count it just under the strike score", async () => {
  const lines = ["what a cunt of a set", "that cunt of a taxi", "the rain was a cunt"]
  for (const line of lines) SCRIPTED[line] = { harassment: SWEAR_LINE_STRIKE_SCORE - 0.001 }
  const r = await liveRoom()
  await sendLines(r, sendToEvent, { swearLines: lines })
  await settle(r)
  expect(await member(r)).toEqual({ status: "active", muted_at: null, muted_by: null })
})

it("counts a line hidden for a contact detail that the model scores as harassment alone, under the strike score", async () => {
  const lines = [1, 2, 3].map((i) => `call me on 98765 4321${i} what a traffic jam`)
  lines.forEach((line, i) => (SCRIPTED[line] = scoresOf(AT_NOBODY[i])))
  const r = await liveRoom()
  // Each line: the contact detail's hidden flag, then the model's.
  await sendLines(r, sendToEvent, { swearLines: lines })
  expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
})

it("counts a slur", async () => {
  const r = await liveRoom()
  // A slur's hide counts by itself: one hidden flag, no model call.
  await sendHidden(r, sendToEvent, "shut up you retard", 1)
  await sendLines(r, sendToEvent, { modelLines: PLAIN_INSULTS.slice(0, 2) })
  expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
})

it("mutes for three plain insults with no listed word", async () => {
  const r = await liveRoom()
  await sendLines(r, sendToEvent, { modelLines: PLAIN_INSULTS })
  expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
})

it("adds nothing to the count for the lines it leaves out: two insults after three of them leave the sender active, a third mutes", async () => {
  const r = await liveRoom()
  await sendLines(r, sendToEvent, { swearLines: AT_NOBODY })
  await resetSpamHistory(r.memberId, r.groupId)
  await sendLines(r, sendToEvent, { modelLines: PLAIN_INSULTS.slice(0, 2) })
  await settle(r)
  expect((await member(r)).status).toBe("active")
  await sendLines(r, sendToEvent, { modelLines: PLAIN_INSULTS.slice(2) })
  expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
})

it("counts a line with a review-only word the model hides as harassment alone, even under the strike score", async () => {
  // A review-only word is a flag for a person, not a hide: the line is the model's alone, as before.
  const lines = ["boli, what a traffic jam", "boli, what a queue at the bar", "sule, what a night"]
  lines.forEach((line, i) => (SCRIPTED[line] = scoresOf(AT_NOBODY[i])))
  const r = await liveRoom()
  await sendLines(r, sendToEvent, { modelLines: lines })
  expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
})

describe("the automatic unmute", () => {
  it("keeps a mute held by three insults with a listed swear word added, beside lines it leaves out", async () => {
    const r = await liveRoom()
    await sendLines(r, sendToEvent, { swearLines: AT_NOBODY.slice(0, 2) })
    await resetSpamHistory(r.memberId, r.groupId)
    await sendLines(r, sendToEvent, {
      swearLines: ["what a pathetic waste of space you are, chutiya", "shut up you useless loser, bhenchod", "you are an idiot, cunt"],
    })
    expect((await muted(r)).status).toBe("muted")
    expect(await checkAndAutoUnmute(r.memberId, r.groupId)).toBe(false)
    expect((await member(r)).status).toBe("muted")
  })

  it("lifts a mute once its strikes are out of the hour, whatever lines it leaves out are still in it", async () => {
    const r = await liveRoom()
    await sendLines(r, sendToEvent, { swearLines: AT_NOBODY })
    await resetSpamHistory(r.memberId, r.groupId)
    await sendLines(r, sendToEvent, { modelLines: PLAIN_INSULTS })
    expect((await muted(r)).status).toBe("muted")
    // The three insults' flags age out of the hour; the three left-out lines' flags stay in it.
    await db.moderation_flags.updateMany({
      where: { chat_group_id: r.groupId, user_id: r.memberId, message: { content: { in: PLAIN_INSULTS } } },
      data: { created_at: new Date(Date.now() - HOUR - 60_000) },
    })
    expect(await checkAndAutoUnmute(r.memberId, r.groupId)).toBe(true)
    expect(await member(r)).toEqual({ status: "active", muted_at: null, muted_by: null })
  })
})

describe("the count, from the flag rows", () => {
  /** A hidden line with the keyword flag and the model flag given, written as the pipeline writes them, then the mute check. */
  async function linesWithFlags(r: Room, keyword: { categories: object; auto_action: string }, harassment: number) {
    for (let i = 0; i < 3; i++) {
      const { id } = await db.chat_messages.create({ data: { chat_group_id: r.groupId, user_id: r.memberId, content: `row line ${i}`, moderation_status: "hidden" }, select: { id: true } })
      const base = { message_id: id, chat_group_id: r.groupId, user_id: r.memberId }
      await db.moderation_flags.create({ data: { ...base, source: "auto_keyword", confidence: 0.9, ...keyword } })
      await db.moderation_flags.create({ data: { ...base, source: "auto_text", categories: { harassment }, confidence: harassment, auto_action: "hidden" } })
    }
    await checkAndAutoMute(r.memberId, r.groupId)
    return member(r)
  }

  it("leaves out a model hide beside a swear-word hide the model has not yet been marked as judging", async () => {
    const r = await liveRoom()
    const keyword = { categories: { profanity: 0.9, unjudged: 0.9 }, auto_action: "hidden" }
    expect(await linesWithFlags(r, keyword, scoresOf(AT_NOBODY[0]).harassment)).toMatchObject({ status: "active" })
  })

  it("counts a model hide beside a review-only keyword flag, which is not a hide", async () => {
    const r = await liveRoom()
    const keyword = { categories: { profanity: 0.5 }, auto_action: "none" }
    expect(await linesWithFlags(r, keyword, scoresOf(AT_NOBODY[0]).harassment)).toMatchObject({ status: "muted", muted_by: null })
  })
})
