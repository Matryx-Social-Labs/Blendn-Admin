import { test, expect, request as playwrightRequest, type APIRequestContext } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { randomUUID } from "node:crypto"
import { io as connect, type Socket } from "socket.io-client"

import { signAccessToken } from "../lib/mobile-auth"
import { roomHandle } from "../lib/room-handle"
import { statePathFor } from "./global-setup"

/**
 * SCRUM-1458 driven through the real server and database: who muted a guest,
 * as the app reads it. Four guests in one live room:
 *
 * - `auto` sends three lines with a slur through `POST /events/:id/chat`; the
 *   keyword filter hides each and the third mutes them, the room's own path
 *   (`checkAndAutoMute`, `muted_by` NULL). No model is called.
 * - `host` is muted by the seeded organizer, through the dashboard's member
 *   route with the organizer's session.
 * - `staff` is muted by the seeded admin through the same route.
 * - `control` is never muted.
 *
 * Each reads both room reads the composer loads (`write.mutedBy`) and is
 * refused a send (`mutedBy` on the 403). The control's reads carry no
 * `mutedBy`. Every guest has a socket in the room: each muted guest's own
 * `chat:memberMuted` carries the word, the control's copy of all three never
 * does. Each member row is read back and printed (`[readback]`).
 */
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1 }) })
const tag = `e2e-t00p1-${randomUUID().slice(0, 8)}`
const HOUR = 60 * 60 * 1000
const users: string[] = []
const contexts: APIRequestContext[] = []
const sockets: Socket[] = []
type Muted = { chatGroupId: string; userId: string; muted: boolean; reason?: string; mutedBy?: string }
let eventId = ""
let roomId = ""

test.afterAll(async () => {
  try {
    for (const s of sockets) s.disconnect()
    for (const c of contexts) await c.dispose()
    if (roomId) {
      await db.moderation_flags.deleteMany({ where: { chat_group_id: roomId } })
      await db.chat_messages.deleteMany({ where: { chat_group_id: roomId } })
      await db.chat_group_members.deleteMany({ where: { chat_group_id: roomId } })
      await db.chat_groups.deleteMany({ where: { id: roomId } })
    }
    if (eventId) {
      await db.audit_logs.deleteMany({ where: { resource_id: { in: users } } })
      await db.event_occurrences.deleteMany({ where: { event_id: eventId } })
      await db.events.deleteMany({ where: { id: eventId } })
    }
    await db.profiles.deleteMany({ where: { id: { in: users } } })
    await db.user.deleteMany({ where: { id: { in: users } } })
  } finally {
    await db.$disconnect()
  }
})

async function guest(label: string) {
  const u = await db.user.create({ data: { email: `${tag}-${label}@e2e.invalid`, name: `${tag} ${label}`, createdAt: new Date(Date.now() - 2 * 24 * HOUR) } })
  users.push(u.id)
  await db.profiles.create({ data: { id: u.id, name: `${tag} ${label}`, onboarded: true, age: 30 } })
  await db.chat_group_members.create({ data: { chat_group_id: roomId, user_id: u.id, anonymous_name: `${tag} Pseudo ${label}` } })
  // Somebody who was there (D-064): an event's room admits a check-in, not a member row. Cascades with the event.
  const occurrence = await db.event_occurrences.findFirstOrThrow({ where: { event_id: eventId }, select: { id: true } })
  await db.event_check_ins.create({
    data: { event_id: eventId, occurrence_id: occurrence.id, user_id: u.id, status: "checked_out", check_in_time: new Date(Date.now() - HOUR), check_out_time: new Date() },
  })
  return u
}

async function context(opts: { token?: string; storageState?: string }, baseURL: string | undefined) {
  const ctx = await playwrightRequest.newContext({
    baseURL,
    ...(opts.storageState && { storageState: opts.storageState }),
    ...(opts.token && { extraHTTPHeaders: { Authorization: `Bearer ${opts.token}` } }),
  })
  contexts.push(ctx)
  return ctx
}

/** A guest's socket in the room, recording every `chat:memberMuted` it hears. */
async function listen(token: string, baseURL: string | undefined) {
  const socket = connect(baseURL ?? "http://localhost:3000", { auth: { token }, transports: ["websocket"] })
  sockets.push(socket)
  const heard: Muted[] = []
  socket.on("chat:memberMuted", (m: Muted) => heard.push(m))
  socket.on("error", (e: unknown) => console.log(`[socket] error ${JSON.stringify(e)}`))
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve())
    socket.once("connect_error", reject)
  })
  socket.emit("join:chat", roomId)
  return heard
}

async function readBack(userId: string, label: string) {
  const [row] = await db.$queryRaw<{ muted_at: Date | null; muted_by: string | null; status: string }[]>`
    SELECT muted_at, muted_by, status::text FROM chat_group_members WHERE user_id = ${userId} AND chat_group_id = ${roomId}::uuid`
  console.log(
    `[readback] ${label}: SELECT muted_at, muted_by, status FROM chat_group_members WHERE user_id = '${userId}' AND chat_group_id = '${roomId}' -> ${JSON.stringify(row)}`
  )
  return row
}

test("a guest reads who muted them, as one word, on both room reads and on the refused send", async ({ baseURL }) => {
  const host = await db.user.findUniqueOrThrow({ where: { email: "organizer@blendn.app" }, select: { id: true } })
  const admin = await db.user.findUniqueOrThrow({ where: { email: "admin@blendn.app" }, select: { id: true } })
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

  const people = { auto: await guest("auto"), host: await guest("host"), staff: await guest("staff"), control: await guest("control") }
  const apps = Object.fromEntries(
    await Promise.all(Object.entries(people).map(async ([k, u]) => [k, await context({ token: signAccessToken(u.id, u.email) }, baseURL)] as const))
  ) as Record<keyof typeof people, APIRequestContext>
  const heard = Object.fromEntries(
    await Promise.all(Object.entries(people).map(async ([k, u]) => [k, await listen(signAccessToken(u.id, u.email), baseURL)] as const))
  ) as Record<keyof typeof people, Muted[]>
  // No ack on a join: give the server's membership check a moment before anything is emitted.
  await new Promise((r) => setTimeout(r, 1500))

  // The room's own path: three slurs, each hidden by the keyword filter; the third mutes.
  for (let i = 1; i <= 3; i++) {
    const res = await apps.auto.post(`/api/mobile/events/${eventId}/chat`, { data: { content: `probe ${i}: you are a retard`, type: "text" } })
    expect(res.status(), await res.text()).toBe(200)
  }
  await expect.poll(async () => (await readBack(people.auto.id, "auto (polling)"))?.status, { timeout: 15_000 }).toBe("muted")

  // A host's mute and a member of staff's, through the dashboard's member route.
  const dashboard = { host: await context({ storageState: statePathFor("organizer") }, baseURL), staff: await context({ storageState: statePathFor("admin") }, baseURL) }
  for (const by of ["host", "staff"] as const) {
    const ref = roomHandle(eventId, people[by].id)
    const res = await dashboard[by].patch(`/api/events/${eventId}/chat/members/${ref}`, { data: { action: "mute" } })
    expect(res.status(), await res.text()).toBe(200)
  }

  const expected = { auto: "auto", host: "host", staff: "staff", control: undefined } as const
  const reactTo = (await db.chat_messages.create({ data: { chat_group_id: roomId, user_id: people.control.id, content: `${tag} react to me` }, select: { id: true } })).id

  // The "Just now" line's source: each muted guest's own copy says who; the bystander's never does.
  for (const key of ["auto", "host", "staff"] as const) {
    await expect.poll(() => heard[key].filter((m) => m.userId === people[key].id && m.muted).length, { timeout: 10_000 }).toBe(1)
    const own = heard[key].find((m) => m.userId === people[key].id && m.muted)
    console.log(`[socket] ${key}'s own chat:memberMuted ${JSON.stringify({ muted: own?.muted, reason: own?.reason, mutedBy: own?.mutedBy })}`)
    expect(own?.mutedBy).toBe(expected[key])
  }
  await expect.poll(() => heard.control.filter((m) => m.muted).length, { timeout: 10_000 }).toBe(3)
  console.log(`[socket] control heard ${JSON.stringify(heard.control.map((m) => ({ muted: m.muted, mutedBy: m.mutedBy })))}`)
  for (const m of heard.control) expect(m).not.toHaveProperty("mutedBy")
  for (const key of Object.keys(people) as (keyof typeof people)[]) {
    const app = apps[key]
    const eventRead = await app.get(`/api/mobile/events/${eventId}/chat`)
    expect(eventRead.status(), await eventRead.text()).toBe(200)
    const groupRead = await app.get(`/api/mobile/chat/groups/${roomId}/messages`)
    expect(groupRead.status(), await groupRead.text()).toBe(200)
    const writes = [(await eventRead.json()).data.write, (await groupRead.json()).data.write]
    console.log(`[drive] ${key}: write ${JSON.stringify(writes.map((w) => ({ reason: w.reason, mutedBy: w.mutedBy })))}`)

    const send = await app.post(`/api/mobile/events/${eventId}/chat`, { data: { content: `${tag} hello from ${key}`, type: "text" } })
    const sent = await send.json()
    console.log(`[drive] ${key}: send ${send.status()} ${JSON.stringify({ errorCode: sent.errorCode, mutedBy: sent.mutedBy, error: sent.error })}`)

    // The other two refusals the composer can meet: a send through the room's own route, and a reaction.
    const groupSend = await app.post(`/api/mobile/chat/groups/${roomId}/messages`, { data: { content: `${tag} hello again from ${key}`, type: "text" } })
    const groupSent = await groupSend.json()
    const react = await app.post(`/api/mobile/chat/groups/${roomId}/messages/${reactTo}/reactions`, { data: { emoji: "🔥" } })
    const reacted = await react.json()
    console.log(`[drive] ${key}: group send ${groupSend.status()} ${JSON.stringify({ errorCode: groupSent.errorCode, mutedBy: groupSent.mutedBy })}; reaction ${react.status()} ${JSON.stringify({ errorCode: reacted.errorCode, reasonCode: reacted.reasonCode, mutedBy: reacted.mutedBy })}`)

    const row = await readBack(people[key].id, key)
    if (key === "control") {
      expect(groupSend.status()).toBe(201)
      expect(react.status()).toBeLessThan(300)
      for (const w of writes) {
        expect(w.reason).toBeNull()
        expect(w).not.toHaveProperty("mutedBy")
      }
      expect(send.status()).toBe(201)
      expect(row).toEqual({ muted_at: null, muted_by: null, status: "active" })
      continue
    }
    for (const w of writes) expect(w).toMatchObject({ allowed: false, reason: "muted", mutedBy: expected[key] })
    expect(send.status()).toBe(403)
    expect(sent).toMatchObject({ errorCode: "USER_MUTED", mutedBy: expected[key] })
    expect(groupSend.status()).toBe(403)
    expect(groupSent).toMatchObject({ errorCode: "USER_MUTED", mutedBy: expected[key] })
    expect(react.status()).toBe(403)
    expect(reacted).toMatchObject({ errorCode: "USER_MUTED", reasonCode: "muted", mutedBy: expected[key] })
    expect(row.status).toBe("muted")
    expect(row.muted_at).not.toBeNull()
    expect(row.muted_by).toBe(key === "auto" ? null : key === "host" ? host.id : admin.id)
  }

  // A refusal that is not a mute (the room locked) carries no mutedBy.
  await db.chat_groups.update({ where: { id: roomId }, data: { status: "locked" } })
  const lockedWrite = (await (await apps.control.get(`/api/mobile/chat/groups/${roomId}/messages`)).json()).data.write
  console.log(`[drive] control in a locked room: write ${JSON.stringify(lockedWrite)}`)
  expect(lockedWrite.reason).toBe("locked")
  expect(lockedWrite).not.toHaveProperty("mutedBy")
  await db.chat_groups.update({ where: { id: roomId }, data: { status: "active" } })

  // The words, pinned: the host's and the filter's are unchanged; staff's blames nobody.
  const sentence = async (key: "auto" | "host" | "staff") =>
    (await (await apps[key].post(`/api/mobile/events/${eventId}/chat`, { data: { content: `${tag} again`, type: "text" } })).json()).error
  expect(await sentence("host")).toBe("The host has muted you in this room.")
  expect(await sentence("auto")).toBe("You are muted in this room. Your messages have been flagged for policy violations.")
  expect(await sentence("staff")).toBe("You are muted in this room.")
})
