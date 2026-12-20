import { test, expect, request as playwrightRequest, type APIRequestContext } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- PROOF RUN ONLY, with the pinned tag below
import { randomUUID } from "node:crypto"

import { signAccessToken } from "../lib/mobile-auth"

/**
 * Which hidden lines are strikes toward the automatic mute, through the real
 * server and database, with the moderation model answering from its recorded
 * scores (`e2e/fixtures/moderation-stub.mjs`). Two guests in one live room,
 * through `POST /events/:id/chat`:
 *
 * - `swearing` sends three lines hidden for a listed swear word that the model
 *   scores as harassment and nothing else, under `SWEAR_LINE_STRIKE_SCORE`:
 *   each hidden, each with its keyword flag and the model's, the guest still
 *   `active`, and a fourth, clean line goes out.
 * - `insults` sends three insults with a listed swear word added, which the
 *   model scores higher: muted on the third, the next send refused.
 *
 * Each guest's flags and member row are read back and printed (`[readback]`).
 */
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1 }) })
const tag = "e2e-t06e-26142294" // PROOF RUN ONLY: the tag run 50655122886 att 3 drew; unpinned before merge
const HOUR = 60 * 60 * 1000
const users: string[] = []
const contexts: APIRequestContext[] = []
let eventId = ""
let roomId = ""

const SWEARING = ["what a cunt of a traffic jam", "that cunt of a queue at the bar", "the bar ran out of ice, what a cunt"]
const INSULTS = ["you're the ugliest person in this room, madarchod", "shut up you useless loser cunt", "you are an idiot, chutiya"]

test.afterAll(async () => {
  try {
    for (const c of contexts) await c.dispose()
    if (roomId) {
      await db.moderation_flags.deleteMany({ where: { chat_group_id: roomId } })
      await db.chat_messages.deleteMany({ where: { chat_group_id: roomId } })
      await db.chat_group_members.deleteMany({ where: { chat_group_id: roomId } })
      await db.chat_groups.deleteMany({ where: { id: roomId } })
    }
    if (eventId) {
      await db.event_occurrences.deleteMany({ where: { event_id: eventId } })
      await db.events.deleteMany({ where: { id: eventId } })
    }
    await db.profiles.deleteMany({ where: { id: { in: users } } })
    await db.user.deleteMany({ where: { id: { in: users } } })
  } finally {
    await db.$disconnect()
  }
})

async function guest(label: string, baseURL: string | undefined) {
  const u = await db.user.create({ data: { email: `${tag}-${label}@e2e.invalid`, name: `${tag} ${label}`, createdAt: new Date(Date.now() - 2 * 24 * HOUR) } })
  users.push(u.id)
  await db.profiles.create({ data: { id: u.id, name: `${tag} ${label}`, onboarded: true, age: 30 } })
  await db.chat_group_members.create({ data: { chat_group_id: roomId, user_id: u.id, anonymous_name: `${tag} Pseudo ${label}` } })
  // Somebody who was there (D-064): an event's room admits a check-in, not a member row. Cascades with the event.
  const occurrence = await db.event_occurrences.findFirstOrThrow({ where: { event_id: eventId }, select: { id: true } })
  await db.event_check_ins.create({
    data: { event_id: eventId, occurrence_id: occurrence.id, user_id: u.id, status: "checked_out", check_in_time: new Date(Date.now() - HOUR), check_out_time: new Date() },
  })
  const app = await playwrightRequest.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${signAccessToken(u.id, u.email)}` } })
  contexts.push(app)
  return { id: u.id, app }
}

async function readBack(userId: string, label: string) {
  const flags = await db.$queryRaw<{ categories: string; auto_action: string }[]>`
    SELECT categories::text, auto_action::text FROM moderation_flags WHERE user_id = ${userId} ORDER BY created_at`
  const [member] = await db.$queryRaw<{ status: string; muted_at: Date | null }[]>`
    SELECT status::text, muted_at FROM chat_group_members WHERE user_id = ${userId}`
  console.log(`[readback] ${label}: SELECT categories::text, auto_action::text FROM moderation_flags WHERE user_id = '${userId}' ORDER BY created_at -> ${JSON.stringify(flags)}`)
  console.log(`[readback] ${label}: SELECT status, muted_at FROM chat_group_members WHERE user_id = '${userId}' -> ${JSON.stringify(member)}`)
  return { flags, member }
}

const hiddenFlags = (userId: string) => db.moderation_flags.count({ where: { user_id: userId, auto_action: "hidden" } })

test("a swear word the model scores as harassment alone is hidden and flagged and is not a strike; an insult with one added is", async ({ baseURL }) => {
  const host = await db.user.findUniqueOrThrow({ where: { email: "organizer@blendn.app" }, select: { id: true } })
  const membership = await db.organisation_members.findFirstOrThrow({ where: { user_id: host.id, role: { in: ["owner", "admin"] } }, select: { org_id: true } })
  const now = Date.now()
  const event = await db.events.create({
    data: {
      slug: tag,
      title: `${tag} night`,
      description: "e2e fixture",
      start_time: new Date(now - HOUR),
      end_time: new Date(now + 3 * HOUR),
      timezone: "UTC",
      status: "published",
      organizer_id: host.id,
      organizer_org_id: membership.org_id,
    },
  })
  eventId = event.id
  await db.event_occurrences.create({
    data: { event_id: eventId, occurs_on: new Date(event.start_time.toISOString().slice(0, 10)), start_time: event.start_time, end_time: event.end_time },
  })
  roomId = (await db.chat_groups.create({ data: { event_id: eventId, name: "room", status: "active" }, select: { id: true } })).id
  const swearing = await guest("swearing", baseURL)
  const insults = await guest("insults", baseURL)

  const send = async (who: { app: APIRequestContext }, content: string) => {
    const res = await who.app.post(`/api/mobile/events/${eventId}/chat`, { data: { content, type: "text" } })
    const body = await res.json()
    console.log(`[drive] ${JSON.stringify(content)} -> ${res.status()} ${JSON.stringify({ hidden: body.data?.message?.moderation_hidden, errorCode: body.errorCode })}`)
    return { status: res.status(), body }
  }

  // Each line: the keyword's hidden flag, then the model's, both written after the response; one line at a time.
  for (const [i, line] of SWEARING.entries()) {
    const { status, body } = await send(swearing, line)
    expect(status).toBe(200)
    expect(body.data.message).toMatchObject({ content: null, moderation_hidden: true })
    await expect.poll(() => hiddenFlags(swearing.id), { timeout: 15_000 }).toBe(2 * (i + 1))
  }
  // Every line judged (`markJudged` runs just before the mute check), then time for a mute that was coming to land.
  await expect.poll(() => db.moderation_flags.count({ where: { user_id: swearing.id, categories: { equals: { profanity: 0.9 } } } }), { timeout: 15_000 }).toBe(3)
  await new Promise((r) => setTimeout(r, 1000))
  const sw = await readBack(swearing.id, "swearing")
  expect(sw.member).toEqual({ status: "active", muted_at: null })
  const kinds = sw.flags.map((f) => `${Object.keys(JSON.parse(f.categories)).join()} ${f.auto_action}`).sort()
  expect(kinds).toEqual([...Array(3).fill("harassment hidden"), ...Array(3).fill("profanity hidden")])
  // No random text in a line the filters read: a tag of eight digits is a phone number to them (1 run in 45, SCRUM-1598).
  expect((await send(swearing, "ok see you at the bar")).status).toBe(201)

  for (const [i, line] of INSULTS.entries()) {
    const { status } = await send(insults, line)
    expect(status).toBe(200)
    await expect.poll(() => hiddenFlags(insults.id), { timeout: 15_000 }).toBe(2 * (i + 1))
  }
  await expect.poll(async () => (await readBack(insults.id, "insults (polling)")).member.status, { timeout: 15_000 }).toBe("muted")
  const refused = await send(insults, "hello again")
  expect(refused.status).toBe(403)
  expect(refused.body.errorCode).toBe("USER_MUTED")
  await readBack(insults.id, "insults")
})
