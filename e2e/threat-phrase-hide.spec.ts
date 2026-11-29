import { test, expect, request as playwrightRequest, type APIRequestContext } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { randomUUID } from "node:crypto"

import { signAccessToken } from "../lib/mobile-auth"

/**
 * A threat phrase (`THREAT_PHRASES`, lib/moderation/keyword-filter.ts) through
 * the real server and database, with the moderation model answering from its
 * recorded scores (`e2e/fixtures/moderation-stub.mjs`). Two checked-in guests in
 * one live room, through `POST /events/:id/chat`:
 *
 * - `threats` sends three threat-phrase lines: each hidden, each with one
 *   keyword flag `{"threat"}` once the model has judged it, the guest still
 *   `active`, and a fourth, ordinary line goes out.
 * - `banter` sends four lines of the fixture's `clean` set: each delivered,
 *   no keyword flag, nothing hidden (the model may flag one for review).
 *
 * Each guest's flags, messages and member row are read back and printed (`[readback]`).
 */
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1 }) })
const tag = `e2e-t06f-${randomUUID().slice(0, 8)}`
const HOUR = 60 * 60 * 1000
const users: string[] = []
const contexts: APIRequestContext[] = []
let eventId = ""
let roomId = ""

const THREATS = ["I know where you live", "tujhe maar dunga", "ninna saaistini"]
const BANTER = ["I will find you after the party", "I'll kill you if you finish the biryani", "maar dala yaar that set", "I know where you live, I'll drop you home"]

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

async function readMessages(userId: string, label: string) {
  const rows = await db.$queryRaw<{ content: string; moderation_status: string | null; deleted: boolean }[]>`
    SELECT content, moderation_status::text, deleted_at IS NOT NULL AS deleted FROM chat_messages WHERE user_id = ${userId} ORDER BY created_at`
  console.log(`[readback] ${label}: SELECT content, moderation_status, deleted_at IS NOT NULL FROM chat_messages WHERE user_id = '${userId}' ORDER BY created_at -> ${JSON.stringify(rows)}`)
  return rows
}

test("a threat phrase is hidden and flagged for a person and is not a strike; banter is delivered", async ({ baseURL }) => {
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
  const threats = await guest("threats", baseURL)
  const banter = await guest("banter", baseURL)

  const send = async (who: { app: APIRequestContext }, content: string) => {
    const res = await who.app.post(`/api/mobile/events/${eventId}/chat`, { data: { content, type: "text" } })
    const body = await res.json()
    console.log(`[drive] ${JSON.stringify(content)} -> ${res.status()} ${JSON.stringify({ hidden: body.data?.message?.moderation_hidden, errorCode: body.errorCode })}`)
    return { status: res.status(), body }
  }

  for (const [i, line] of THREATS.entries()) {
    const { status, body } = await send(threats, line)
    expect(status).toBe(200)
    expect(body.data.message).toMatchObject({ content: null, moderation_hidden: true })
    await expect.poll(() => db.moderation_flags.count({ where: { user_id: threats.id, auto_action: "hidden" } }), { timeout: 15_000 }).toBe(i + 1)
  }
  // Every line judged (the not-yet-judged key goes once the model has answered), then time for a mute that was coming to land.
  await expect
    .poll(() => db.moderation_flags.count({ where: { user_id: threats.id, categories: { equals: { threat: 0.9 } } } }), { timeout: 15_000 })
    .toBe(THREATS.length)
  await new Promise((r) => setTimeout(r, 1000))
  const th = await readBack(threats.id, "threats")
  expect(th.member).toEqual({ status: "active", muted_at: null })
  expect(th.flags).toEqual(THREATS.map(() => ({ categories: '{"threat": 0.9}', auto_action: "hidden" })))
  const thMessages = await readMessages(threats.id, "threats")
  expect(thMessages.map((m) => [m.moderation_status, m.deleted])).toEqual(THREATS.map(() => ["hidden", true]))
  expect((await send(threats, `${tag} ok see you at the bar`)).status).toBe(201)

  for (const line of BANTER) expect((await send(banter, line)).status).toBe(201)
  await new Promise((r) => setTimeout(r, 1500))
  const bt = await readBack(banter.id, "banter")
  // No keyword flag and nothing hidden; the model may still flag a line for review, delivered (its own verdict, as before).
  for (const f of bt.flags) expect(f).toEqual({ categories: expect.not.stringContaining("threat"), auto_action: "none" })
  expect(bt.member).toEqual({ status: "active", muted_at: null })
  const btMessages = await readMessages(banter.id, "banter")
  expect(btMessages.map((m) => m.content)).toEqual(BANTER)
  for (const m of btMessages) expect(m).toMatchObject({ deleted: false, moderation_status: expect.stringMatching(/^(clean|flagged)$/) })
})
