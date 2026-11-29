import { test, expect, request as playwrightRequest, type APIRequestContext } from "@playwright/test"
import { PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import bcrypt from "bcryptjs"
import { randomUUID } from "node:crypto"

import { signAccessToken } from "../lib/mobile-auth"

/**
 * SCRUM-1479 driven through the real server and database. An adult has a
 * friendship and a conversation with an account, which is then stamped as known
 * to be under 18 the way `scripts/under-18-accounts.ts --apply` writes it
 * (`profiles.under_18_since = now()` on a profile whose age is under 18). The
 * adult's friends list and inbox, read after the stamp, do not show it; a send into the existing
 * conversation answers exactly as a send to a peer erased through
 * `DELETE /api/mobile/account`, and writes nothing — the conversation's
 * `private_messages` count is read back before and after and printed
 * (`[readback]`). A friend and conversation with an ordinary adult are the
 * control. No device: the iOS leg is driven separately.
 */
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, max: 1 }) })
const tag = `e2e-t07c-${randomUUID().slice(0, 8)}`
const DAY = 24 * 60 * 60 * 1000
const users: string[] = []
const contexts: APIRequestContext[] = []
// A throwaway password for the account erased below; it exists for this run only.
const GONE_PASSWORD = randomUUID()

async function person(label: string, password?: string) {
  const u = await db.user.create({
    data: {
      email: `${tag}-${label}@e2e.invalid`,
      name: `${tag} ${label}`,
      createdAt: new Date(Date.now() - 2 * DAY),
      ...(password && { password: await bcrypt.hash(password, 4) }),
    },
  })
  users.push(u.id)
  await db.profiles.create({ data: { id: u.id, name: `${tag} ${label}`, onboarded: true, age: 30 } })
  return u
}

/** The pair as `friendships` and `private_conversations` store it: `user1_id < user2_id` (uuids compare the same in C and JS). */
const pair = (a: string, b: string) => (a < b ? { user1_id: a, user2_id: b } : { user1_id: b, user2_id: a })

const messagesIn = async (conversationId: string) =>
  Number((await db.$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM private_messages WHERE conversation_id = ${conversationId}::uuid`)[0].count)

test.afterAll(async () => {
  try {
    for (const c of contexts) await c.dispose()
    const theirs = { OR: [{ user1_id: { in: users } }, { user2_id: { in: users } }] }
    await db.private_messages.deleteMany({ where: { conversation: theirs } })
    await db.private_conversations.deleteMany({ where: theirs })
    await db.friendships.deleteMany({ where: theirs })
    await db.audit_logs.deleteMany({ where: { OR: [{ resource_id: { in: users } }, { user_id: { in: users } }] } })
    await db.deleted_account_records.deleteMany({ where: { user_id: { in: users } } })
    await db.profiles.deleteMany({ where: { id: { in: users } } })
    await db.user.deleteMany({ where: { id: { in: users } } })
  } finally {
    await db.$disconnect()
  }
})

test("a stamped account leaves the adult's lists, and a send into their conversation is refused as for an erased peer", async ({ baseURL }) => {
  const adult = await person("adult")
  const teen = await person("teen")
  const control = await person("control")
  const gone = await person("gone", GONE_PASSWORD)
  const as = async (u: { id: string; email: string }) => {
    const ctx = await playwrightRequest.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${signAccessToken(u.id, u.email)}` } })
    contexts.push(ctx)
    return ctx
  }
  const app = await as(adult)

  for (const other of [teen, control, gone]) await db.friendships.create({ data: pair(adult.id, other.id) })
  const conversationWith = async (other: string) => (await db.private_conversations.create({ data: pair(adult.id, other), select: { id: true } })).id
  const [withTeen, withControl, withGone] = [await conversationWith(teen.id), await conversationWith(control.id), await conversationWith(gone.id)]
  await db.private_messages.create({ data: { conversation_id: withTeen, sender_id: teen.id, message_text: `${tag} hello from before` } })

  // The erased peer every answer is compared with, erased by its own app.
  const erased = await (await as(gone)).delete("/api/mobile/account", { data: { password: GONE_PASSWORD } })
  expect(erased.status(), await erased.text()).toBe(200)

  const friends = async () => JSON.stringify(await (await app.get("/api/mobile/friends")).json())
  const inbox = async () => JSON.stringify(await (await app.get("/api/mobile/conversations")).json())
  expect(await friends()).toContain(teen.id)
  expect(await inbox()).toContain(withTeen)

  // As the script stamps: a profile whose age is under 18 gets `under_18_since` once.
  await db.profiles.update({ where: { id: teen.id }, data: { age: 16 } })
  await db.profiles.updateMany({ where: { id: teen.id, under_18_since: null }, data: { under_18_since: new Date() } })

  const [friendsAfter, inboxAfter] = [await friends(), await inbox()]
  expect(friendsAfter).toContain(control.id)
  expect(friendsAfter).not.toContain(teen.id)
  expect(inboxAfter).toContain(withControl)
  expect(inboxAfter).not.toContain(withTeen)

  const before = await messagesIn(withTeen)
  const send = async (conversationId: string) => {
    const res = await app.post(`/api/mobile/conversations/${conversationId}/messages`, { data: { text: `${tag} still there?` } })
    return { status: res.status(), body: await res.json() }
  }
  expect((await send(withControl)).status).toBe(200)
  const [toTeen, toGone] = [await send(withTeen), await send(withGone)]
  expect(toTeen.status).toBe(404)
  expect(toTeen).toEqual(toGone)
  const after = await messagesIn(withTeen)
  expect(after).toBe(before)
  console.log(
    `[readback] SELECT count(*) FROM private_messages WHERE conversation_id = '${withTeen}'; -> before the send ${before}, after ${after}` +
      ` | send to the stamped account ${toTeen.status} ${JSON.stringify(toTeen.body)} | send to the erased peer ${toGone.status} ${JSON.stringify(toGone.body)}`
  )

  // Reading the history is unchanged.
  const history = await app.get(`/api/mobile/conversations/${withTeen}/messages`)
  expect(history.status()).toBe(200)
  expect(await history.text()).toContain(`${tag} hello from before`)
})
