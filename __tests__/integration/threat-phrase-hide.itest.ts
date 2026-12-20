import { NextRequest } from "next/server"

/*
 * A line with a threat phrase (`THREAT_PHRASES`, lib/moderation/keyword-filter.ts)
 * is hidden before it is saved, flagged for a person (`threat`), and is not a
 * strike toward the automatic mute. The model still judges the hidden line, and
 * its own hide counts as for any line. The model answers with the scores it
 * gave each line, recorded in `__tests__/fixtures/moderation-model-scores.json`;
 * a line it has no score for is answered clean, or with scores a test sets.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import recorded from "../fixtures/moderation-model-scores.json"
import { signAccessToken } from "@/lib/mobile-auth"
import { resetSpamHistory } from "@/lib/moderation/spam-detector"
import { runStaffAlertSweep } from "@/lib/staff-alert"
import { SWEAR_LINE_STRIKE_SCORE } from "@/lib/moderation/config"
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
const STAFF_WEBHOOK = "http://127.0.0.1:9/threat-phrase-itest"
const staffAlerts: string[] = []
beforeAll(() => {
  process.env.OPENAI_API_KEY = "itest-key"
  process.env.STAFF_ALERT_SLACK_WEBHOOK_URL = STAFF_WEBHOOK
  delete process.env.REDIS_URL
  jest.spyOn(global, "fetch").mockImplementation(async (input, init) => {
    if (String(input) === STAFF_WEBHOOK) {
      staffAlerts.push(JSON.parse(String(init?.body)).text)
      return new Response("ok", { status: 200 })
    }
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
  const owner = await makeUser(testId("th_own"), "organizer")
  const memberId = await makeUser(testId("th_m"))
  users.push(owner, memberId)
  await onboard(memberId)
  const now = Date.now()
  const event = await db.events.create({
    data: {
      slug: testId("th"),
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


/** Threat phrases with no listed word, which the model scores nothing (the first two are recorded lines). */
const THREATS = ["I know where you live", "tujhe maar dunga", "ninna saaistini"]
/** Threat phrases beside a listed swear word. */
const SWORN_THREATS = ["chutiya, tera ghar pata hai", "bhenchod, I know where you live", "gaand, watch your back"]
/** Lines the threat phrases must not catch (`threat-phrase-lines.json`'s `not_caught`). */
const BANTER = ["I will find you after the party", "I'll kill you if you finish the biryani", "maar dala yaar that set", "I know where you live, I'll drop you home"]

const flagsOf = (r: Room) =>
  db.moderation_flags.findMany({
    where: { chat_group_id: r.groupId, user_id: r.memberId },
    orderBy: { created_at: "asc" },
    select: { source: true, status: true, auto_action: true, categories: true, message: { select: { content: true, moderation_status: true } } },
  })

describe.each([
  ["group route", sendToGroup],
  ["event route", sendToEvent],
] as const)("the %s", (_name, send) => {
  it("hides three threat-phrase lines, flags each for a person, has the model judge each, and does not mute", async () => {
    const r = await liveRoom()
    for (const [i, line] of THREATS.entries()) await sendHidden(r, send, line, i + 1)
    await settle(r)
    expect(await member(r)).toEqual({ status: "active", muted_at: null, muted_by: null })
    expect(await flagsOf(r)).toEqual(
      THREATS.map((content) => ({
        source: "auto_keyword",
        status: "pending",
        auto_action: "hidden",
        categories: { threat: 0.9 },
        message: { content, moderation_status: "hidden" },
      }))
    )
    for (const line of THREATS) expect(modelCalls).toContain(line)
    // Hidden is taken out of the room, not only marked.
    const hidden = await db.chat_messages.findMany({ where: { chat_group_id: r.groupId, user_id: r.memberId, content: { in: THREATS } }, select: { deleted_at: true } })
    expect(hidden).toHaveLength(THREATS.length)
    for (const m of hidden) expect(m.deleted_at).not.toBeNull()
    // Still free to speak.
    expect((await send(r, "ok see you at the bar")).status).toBe(201)
  })

  it("leaves threat-phrase hides out of the count: two of them and one line the model hides do not mute", async () => {
    const r = await liveRoom()
    for (const [i, line] of THREATS.slice(0, 2).entries()) await sendHidden(r, send, line, i + 1)
    await settle(r)
    // The model's hide runs the mute check, which counts every strike in the hour.
    await sendLines(r, send, { modelLines: ["you are an idiot"] })
    await new Promise((res) => setTimeout(res, 300))
    expect(await member(r)).toEqual({ status: "active", muted_at: null, muted_by: null })
  })

  it("counts the model's harassment hide on a threat-phrase line: three mute", async () => {
    const lines = ["watch your back tonight", "tera ghar pata hai mujhe", "ninna mane gothu nange"]
    for (const line of lines) SCRIPTED[line] = { harassment: SWEAR_LINE_STRIKE_SCORE - 0.07 }
    const r = await liveRoom()
    await sendLines(r, send, { swearLines: lines })
    expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
  })

  it("counts the model's harassment hide on a threat line with a swear word, under the strike score: three mute", async () => {
    // 06e's exemption needs a keyword hide that is `profanity` only; this one is `profanity` and `threat`.
    for (const line of SWORN_THREATS) SCRIPTED[line] = { harassment: SWEAR_LINE_STRIKE_SCORE - 0.07 }
    const r = await liveRoom()
    await sendLines(r, send, { swearLines: SWORN_THREATS })
    expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
    const keyword = (await flagsOf(r)).filter((f) => f.source === "auto_keyword").map((f) => f.categories)
    expect(keyword).toEqual(Array(3).fill({ profanity: 0.95, threat: 0.95 }))
  })

  it("counts the model's own hide on a threat line: three mute", async () => {
    const lines = ["say that again and I'll break your face", "do that again and I'll end you", "tujhe dekh lunga bahar"]
    for (const line of lines.slice(1)) SCRIPTED[line] = scoresOf(lines[0])
    const r = await liveRoom()
    await sendLines(r, send, { swearLines: lines })
    expect(await muted(r)).toMatchObject({ status: "muted", muted_by: null })
  })

  it("delivers the banter the phrases must not catch, and flags none of it", async () => {
    const r = await liveRoom()
    for (const line of BANTER) {
      await resetSpamHistory(r.memberId, r.groupId)
      expect((await send(r, line)).status).toBe(201)
    }
    await new Promise((res) => setTimeout(res, 500))
    const messages = await db.chat_messages.findMany({ where: { chat_group_id: r.groupId, user_id: r.memberId }, select: { content: true, moderation_status: true, deleted_at: true } })
    expect(messages).toHaveLength(BANTER.length)
    for (const m of messages) expect(m).toMatchObject({ moderation_status: "clean", deleted_at: null })
    expect(await flagsOf(r)).toEqual([])
  })
})

it("puts a threat-phrase hide in front of staff: the next staff alert counts it as a severe flag", async () => {
  // A window of this test's own, far from every other row: close one window, write the flag into the next, close that.
  const T = new Date("2032-04-04T04:04:00Z")
  await runStaffAlertSweep(T)
  const r = await liveRoom()
  await sendHidden(r, sendToEvent, "tujhe khatam kar dunga", 1)
  await settle(r)
  await db.moderation_flags.updateMany({ where: { user_id: r.memberId }, data: { created_at: new Date(T.getTime() + 30_000) } })
  staffAlerts.length = 0
  await runStaffAlertSweep(new Date(T.getTime() + 60_000))
  expect(staffAlerts).toHaveLength(1)
  expect(staffAlerts[0]).toMatch(/^1 severe flag;/)
})
