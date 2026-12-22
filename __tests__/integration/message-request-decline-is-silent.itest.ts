import { randomUUID } from "node:crypto"

import { NextRequest } from "next/server"

process.env.MOBILE_JWT_SECRET = process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"

jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
// The real module, watched: what the sender reads is the bell row; what their lock screen shows is the push.
jest.mock("@/lib/push-notifications", () => {
  const actual = jest.requireActual<typeof import("@/lib/push-notifications")>("@/lib/push-notifications")
  return { ...actual, sendPushNotification: jest.fn(actual.sendPushNotification) }
})
// The real module too: one case makes a conversation fail to open.
jest.mock("@/lib/conversations", () => {
  const actual = jest.requireActual<typeof import("@/lib/conversations")>("@/lib/conversations")
  return { ...actual, openConversation: jest.fn(actual.openConversation) }
})

import { conversationPair, mayConverse, openConversation } from "@/lib/conversations"
import { signAccessToken } from "@/lib/mobile-auth"
import { sendPushNotification } from "@/lib/push-notifications"

import { cleanup, closeDb, db, makeUser } from "./helpers"
import { raceTheLock, untilQueuedOnARow } from "./pair-lock"

/**
 * SCRUM-621: a decline tells the sender nothing. The owner's ruling of 2026-10-09
 * (N1) and the product's no-declined-state rule: no push, and no bell row either
 * (`recordNotification` writes the row for every type that is not in
 * NOT_IN_THE_BELL, so a push call alone is a notification). Accept keeps its
 * push. The real push module runs, watched: the assertions are on the call to it
 * and on the `notifications` table, which is what the sender would read.
 *
 * Note the bell row alone proves nothing here: on a decline the payload carried
 * `conversationId: undefined`, which Prisma refuses for a JSON column, so
 * `recordNotification` logged a warning and wrote nothing -- by accident, while
 * the push to the sender's devices went out. The call is the thing to pin.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const respond = require("@/app/api/mobile/message-requests/[requestId]/respond/route") as typeof import("@/app/api/mobile/message-requests/[requestId]/respond/route")

const users: string[] = []

afterAll(async () => {
  await db.notifications.deleteMany({ where: { user_id: { in: users } } })
  await db.message_requests.deleteMany({ where: { OR: [{ sender_id: { in: users } }, { recipient_id: { in: users } }] } })
  await db.private_conversations.deleteMany({ where: { OR: [{ user1_id: { in: users } }, { user2_id: { in: users } }] } })
  await cleanup(users, [])
  await closeDb()
})

async function pending() {
  const sender = await makeUser("mrd-sender")
  const recipient = await makeUser("mrd-recipient")
  users.push(sender, recipient)
  const request = await db.message_requests.create({ data: { sender_id: sender, recipient_id: recipient, message: "hi there", status: "pending" } })
  const { email } = await db.user.findUniqueOrThrow({ where: { id: recipient }, select: { email: true } })
  return { sender, recipient, requestId: request.id, token: signAccessToken(recipient, email) }
}

const answer = (requestId: string, token: string, action: "accept" | "decline" | "block") =>
  respond.POST(
    new NextRequest(`http://localhost/api/mobile/message-requests/${requestId}/respond`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ action }),
    }),
    { params: Promise.resolve({ requestId }) }
  )

/** The push is fire and forget; give it a moment to write its bell row if it is going to. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 400))
const bellFor = (userId: string) => db.notifications.findMany({ where: { user_id: userId, kind: "message_request_response" } })

describe("POST /message-requests/:id/respond", () => {
  it.each(["decline", "block"] as const)("%s writes nothing the sender can read: no bell row, no push", async (action) => {
    const { sender, requestId, token } = await pending()
    ;(sendPushNotification as jest.Mock).mockClear()

    const res = await answer(requestId, token, action)
    await settle()

    expect(res.status).toBe(200)
    expect((await db.message_requests.findUniqueOrThrow({ where: { id: requestId } })).status).toBe(action === "decline" ? "declined" : "blocked")
    expect(sendPushNotification).not.toHaveBeenCalled()
    expect(await bellFor(sender)).toHaveLength(0)
  })

  it("accept still tells the sender, naming nobody (SCRUM-1266)", async () => {
    const { sender, requestId, token } = await pending()
    ;(sendPushNotification as jest.Mock).mockClear()

    expect((await answer(requestId, token, "accept")).status).toBe(200)
    await settle()

    expect(sendPushNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: sender, title: "Message request accepted", body: "Your message request was accepted" })
    )
    const rows = await bellFor(sender)
    expect(rows).toHaveLength(1)
    expect(rows[0].title).toMatch(/accepted/i)
  })
})

describe("an accept is decided under the pair's lock (SCRUM-1630)", () => {
  type Pair = Awaited<ReturnType<typeof pending>>
  const report = (by: string, about: string) => db.user_reports.create({ data: { reporter_id: by, reported_id: about, reason: "harassment" } })
  const read = async (res: Response) => ({ status: res.status, body: await res.json() })
  const accept = (w: Pair) => answer(w.requestId, w.token, "accept")
  /** The accept, held at the pair's lock while `meanwhile` happens. */
  const acceptDuring = (w: Pair, meanwhile?: () => Promise<unknown>) => raceTheLock({ id: w.sender }, { id: w.recipient }, () => accept(w), meanwhile)
  const statusOf = async (w: Pair) => (await db.message_requests.findUniqueOrThrow({ where: { id: w.requestId } })).status
  const conversations = (w: Pair) =>
    db.private_conversations.findMany({ where: { OR: [{ user1_id: w.sender, user2_id: w.recipient }, { user1_id: w.recipient, user2_id: w.sender }] } })

  beforeEach(() => {
    ;(sendPushNotification as jest.Mock).mockClear()
  })

  async function expectNothingOpened(w: Pair) {
    await settle()
    expect(await conversations(w)).toEqual([])
    expect(await mayConverse(w.sender, w.recipient)).toBe(false)
    expect(sendPushNotification).not.toHaveBeenCalled()
    expect(await bellFor(w.sender)).toEqual([])
  }

  it.each([
    ["the recipient reported the sender", (w: Pair) => report(w.recipient, w.sender)],
    ["the sender reported the recipient", (w: Pair) => report(w.sender, w.recipient)],
  ])("%s: it answers as a request nobody has, then and on every later try", async (_, file) => {
    const w = await pending()
    await file(w)
    const nobodys = await read(await answer(randomUUID(), w.token, "accept"))
    expect(nobodys.status).toBe(404)
    for (const action of ["accept", "accept", "decline", "block"] as const) {
      expect(await read(await answer(w.requestId, w.token, action))).toEqual(nobodys)
    }
    await expectNothingOpened(w)
  })

  it("a report filed while the accept waits counts", async () => {
    const w = await pending()
    expect((await acceptDuring(w, () => report(w.recipient, w.sender))).status).toBe(404)
    await expectNothingOpened(w)
  })

  it("a request blocked while the accept waits stays blocked", async () => {
    const w = await pending()
    const res = await acceptDuring(w, async () => {
      await db.blocked_users.create({ data: { blocker_id: w.sender, blocked_id: w.recipient } })
      await db.message_requests.update({ where: { id: w.requestId }, data: { status: "blocked" } })
    })
    expect(res.status).toBe(400)
    expect(await statusOf(w)).toBe("blocked")
    await expectNothingOpened(w)
  })

  it("a request declined while the accept waits answers as a request nobody has", async () => {
    const w = await pending()
    const res = await acceptDuring(w, () => db.message_requests.update({ where: { id: w.requestId }, data: { status: "declined" } }))
    expect(res.status).toBe(404)
    expect(await statusOf(w)).toBe("declined")
    await expectNothingOpened(w)
  })

  it.each([
    ["blocked", 400],
    ["declined", 404],
  ] as const)("a request %s while its conversation opens stays so, answers %i as a later try does, and the conversation is rolled back", async (status, code) => {
    const w = await pending()
    let accepting!: Promise<Response>
    await db.$transaction(
      async (tx) => {
        // The sender's row, as an account deletion holds it: the new conversation waits for it.
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${w.sender} FOR UPDATE`
        accepting = accept(w)
        await untilQueuedOnARow()
        await db.message_requests.update({ where: { id: w.requestId }, data: { status } })
      },
      { timeout: 20_000 }
    )
    const lost = await read(await accepting)
    expect(lost.status).toBe(code)
    expect(lost).toEqual(await read(await accept(w)))
    expect(await statusOf(w)).toBe(status)
    await expectNothingOpened(w)
  })

  it("an accept whose conversation fails to open is an error, and the request still waits", async () => {
    const w = await pending()
    ;(openConversation as jest.Mock).mockRejectedValueOnce(new Error("no connection"))
    expect((await accept(w)).status).toBe(500)
    expect(await statusOf(w)).toBe("pending")
    await expectNothingOpened(w)
  })

  it("with a block between the two and the request still pending, it is refused and stays pending", async () => {
    const w = await pending()
    await db.blocked_users.create({ data: { blocker_id: w.sender, blocked_id: w.recipient } })
    expect((await accept(w)).status).toBe(403)
    expect(await statusOf(w)).toBe("pending")
    await expectNothingOpened(w)
  })

  it("a report about somebody else changes nothing: one conversation, and the sender is told", async () => {
    const [w, other] = [await pending(), await pending()]
    await report(w.recipient, other.sender)
    const res = await read(await acceptDuring(w))
    const rows = await conversations(w)
    expect(rows).toHaveLength(1)
    expect(res).toMatchObject({ status: 200, body: { data: { status: "accepted", conversationId: rows[0].id } } })
    expect(await statusOf(w)).toBe("accepted")
    expect(sendPushNotification).toHaveBeenCalledTimes(1)
  })

  it("two who left each other before: 409, and the closed conversation stays closed", async () => {
    const w = await pending()
    const [user1_id, user2_id] = conversationPair(w.sender, w.recipient)
    await db.private_conversations.create({ data: { user1_id, user2_id, closed_at: new Date(), closed_reason: "unmatch" } })
    expect((await accept(w)).status).toBe(409)
    expect(await statusOf(w)).toBe("accepted")
    expect((await conversations(w)).map((c) => c.closed_at !== null)).toEqual([true])
  })
})
