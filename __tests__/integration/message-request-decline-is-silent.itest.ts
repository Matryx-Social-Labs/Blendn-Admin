import { randomUUID } from "node:crypto"

import type { Prisma } from "@prisma/client"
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
// And these two: one case makes a block fail half way, one the closing of a socket room after the commit.
jest.mock("@/lib/block-pair", () => {
  const actual = jest.requireActual<typeof import("@/lib/block-pair")>("@/lib/block-pair")
  return { ...actual, blockPairIn: jest.fn(actual.blockPairIn) }
})
jest.mock("@/lib/socket-server", () => ({ ...jest.requireActual("@/lib/socket-server"), closeConversationRoom: jest.fn() }))

import { blockPairIn } from "@/lib/block-pair"
import { blockedEitherWay, conversationPair, mayConverse, openConversation } from "@/lib/conversations"
import { signAccessToken } from "@/lib/mobile-auth"
import { sendPushNotification } from "@/lib/push-notifications"
import { closeConversationRoom } from "@/lib/socket-server"

import { cleanup, closeDb, db, makeUser } from "./helpers"
import { raceTheLock, untilQueuedOnARow, untilWaiting } from "./pair-lock"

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

type Action = "accept" | "decline" | "block"

const answer = (requestId: string, token: string, action: Action) =>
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
  type Tx = Prisma.TransactionClient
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
    for (const action of ["accept", "accept", "decline"] as const) {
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

  it.each([
    ["deleted", (tx: Tx, id: string) => tx.user.update({ where: { id }, data: { deletedAt: new Date() } })],
    ["suspended", (tx: Tx, id: string) => tx.user.update({ where: { id }, data: { suspended_at: new Date() } })],
    ["locked as under 18", (tx: Tx, id: string) => tx.profiles.create({ data: { id, name: "Test", under_18_since: new Date() } })],
  ] as const)("a sender whose account is %s while the conversation opens: as a request nobody has, and it is rolled back (SCRUM-1668)", async (_, end) => {
    const w = await pending()
    let accepting!: Promise<Response>
    await db.$transaction(
      async (tx) => {
        // As an account deletion holds it: the new conversation waits for this row.
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${w.sender} FOR UPDATE`
        accepting = accept(w)
        await untilQueuedOnARow()
        await end(tx, w.sender)
      },
      { timeout: 20_000 }
    )
    const lost = await read(await accepting)
    expect(lost.status).toBe(404)
    expect(lost).toEqual(await read(await accept(w)))
    expect(await statusOf(w)).toBe("pending")
    await expectNothingOpened(w)
  })

  describe("a decline and a block too (SCRUM-1668)", () => {
    const block = (w: Pair) => answer(w.requestId, w.token, "block")
    const blocks = (w: Pair) =>
      db.blocked_users.findMany({ where: { blocker_id: { in: [w.sender, w.recipient] } }, select: { blocker_id: true, blocked_id: true } })

    it("a block that fails half way leaves the request waiting and no block, and a retry writes both", async () => {
      const w = await pending()
      jest.mocked(blockPairIn).mockImplementationOnce(async (...args) => {
        await jest.requireActual<typeof import("@/lib/block-pair")>("@/lib/block-pair").blockPairIn(...args)
        throw new Error("connection lost")
      })

      expect((await block(w)).status).toBe(500)
      expect(await statusOf(w)).toBe("pending")
      expect(await blocks(w)).toEqual([])

      expect((await block(w)).status).toBe(200)
      // As at every other block door: when it was blocked is on the block's own row.
      expect(await db.message_requests.findUniqueOrThrow({ where: { id: w.requestId } })).toMatchObject({ status: "blocked", responded_at: null })
      expect(await blocks(w)).toEqual([{ blocker_id: w.recipient, blocked_id: w.sender }])
    })

    // SCRUM-1737: a block is about the person, whatever became of their request.
    it.each([
      ["the sender blocked them", (w: Pair) => db.$transaction((tx) => blockPairIn(tx, w.sender, w.recipient)), "blocked"],
      ["they declined it", (w: Pair) => answer(w.requestId, w.token, "decline"), "declined"],
      ["they accepted it", accept, "accepted"],
      ["they blocked it already", block, "blocked"],
    ] as const)("a block after %s: 200, a block of their own that outlives the other's, and the request keeps its answer", async (_, before, status) => {
      const w = await pending()
      await before(w)

      expect(await read(await block(w))).toMatchObject({ status: 200, body: { data: { status: "blocked", conversationId: null } } })

      expect(await statusOf(w)).toBe(status)
      expect((await conversations(w)).map((c) => c.closed_reason)).toEqual(status === "accepted" ? ["block"] : [])
      await db.blocked_users.deleteMany({ where: { blocker_id: w.sender } })
      expect(await blocks(w)).toEqual([{ blocker_id: w.recipient, blocked_id: w.sender }])
      expect(await blockedEitherWay(w.sender, w.recipient)).toBe(true)
      // The sender hears of an accept, and never of the block.
      await settle()
      expect(sendPushNotification).toHaveBeenCalledTimes(status === "accepted" ? 1 : 0)
    })

    it("a block on a request that is not theirs is the 404 of an id nobody has, waiting or answered, and stores nothing", async () => {
      const [w, stranger] = [await pending(), await pending()]
      const senders = signAccessToken(w.sender, `${w.sender}@itest.invalid`)
      const nobodys = await read(await answer(randomUUID(), stranger.token, "block"))
      expect(nobodys.status).toBe(404)
      for (const status of ["pending", "declined"] as const) {
        await db.message_requests.update({ where: { id: w.requestId }, data: { status } })
        expect(await read(await answer(w.requestId, stranger.token, "block"))).toEqual(nobodys)
        expect(await read(await answer(w.requestId, senders, "block"))).toEqual(nobodys)
        expect(await statusOf(w)).toBe(status)
      }
      expect(await db.blocked_users.count({ where: { blocker_id: { in: [w.sender, w.recipient, stranger.recipient] } } })).toBe(0)
    })

    it("a block that waits while the sender blocks them: both blocks stand", async () => {
      const w = await pending()
      const res = await raceTheLock({ id: w.sender }, { id: w.recipient }, () => block(w), async () => {
        await db.blocked_users.create({ data: { blocker_id: w.sender, blocked_id: w.recipient } })
        await db.message_requests.update({ where: { id: w.requestId }, data: { status: "blocked" } })
      })
      expect(res.status).toBe(200)
      expect(await blocks(w)).toHaveLength(2)
      expect(await blocks(w)).toContainEqual({ blocker_id: w.recipient, blocked_id: w.sender })
    })

    /** Two answers at once: `first` waits for rows somebody else holds, `second` comes behind it, and the rows are let go. */
    async function atOnce(w: Pair, first: Action, second: Action) {
      let both!: Promise<Response[]>
      await db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${w.sender} FOR UPDATE`
          await tx.$queryRaw`SELECT id FROM message_requests WHERE id = ${w.requestId}::uuid FOR UPDATE`
          const one = answer(w.requestId, w.token, first)
          await untilWaiting(1)
          let answered = false
          const two = answer(w.requestId, w.token, second).finally(() => {
            answered = true
          })
          both = Promise.all([one, two])
          await untilWaiting(2, () => answered)
        },
        { timeout: 20_000 }
      )
      return Promise.all((await both).map(read))
    }

    it.each([
      ["block", "accept", 400, "blocked"],
      ["block", "block", 200, "blocked"],
      ["accept", "block", 200, "accepted"],
      ["accept", "decline", 400, "accepted"],
      ["decline", "accept", 404, "declined"],
      ["decline", "block", 200, "declined"],
    ] as const)("%s, and %s at the same moment: the first stands, and the second hears %i as a later try does", async (first, second, code, status) => {
      const w = await pending()
      const blocked = first === "block" || second === "block"

      const [one, two] = await atOnce(w, first, second)

      expect([one.status, two.status]).toEqual([200, code])
      expect(two).toEqual(await read(await answer(w.requestId, w.token, second)))
      expect(await statusOf(w)).toBe(status)
      expect(await blocks(w)).toEqual(blocked ? [{ blocker_id: w.recipient, blocked_id: w.sender }] : [])
      expect((await conversations(w)).map((c) => c.closed_reason)).toEqual(status === "accepted" ? [blocked ? "block" : null] : [])
      await settle()
      expect(sendPushNotification).toHaveBeenCalledTimes(status === "accepted" ? 1 : 0)
    })

    it.each([
      ["a first block", false],
      ["a block they already had", true],
    ] as const)("%s while the sender's account is being deleted: neither waits for the other in a circle, and both stand", async (_, already) => {
      const w = await pending()
      if (already) await db.blocked_users.create({ data: { blocker_id: w.recipient, blocked_id: w.sender } })
      let blocking!: Promise<Response>
      let answered = false
      await db.$transaction(
        async (tx) => {
          // In `eraseAccount`'s order: the person, and then the requests they sent.
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${w.sender} FOR UPDATE`
          blocking = block(w).finally(() => {
            answered = true
          })
          // The first waits for the person; the other has nothing to wait for.
          await untilWaiting(1, () => answered)
          await tx.message_requests.updateMany({ where: { sender_id: w.sender }, data: { message: null } })
        },
        { timeout: 20_000 }
      )
      expect((await blocking).status).toBe(200)
      expect(await db.message_requests.findUniqueOrThrow({ where: { id: w.requestId } })).toMatchObject({ status: "blocked", message: null })
      expect(await blocks(w)).toHaveLength(1)
    })

    it("a socket room that fails to close, after the commit, leaves the block standing: 500, and 200 on a retry", async () => {
      const w = await pending()
      const [user1_id, user2_id] = conversationPair(w.sender, w.recipient)
      const { id } = await db.private_conversations.create({ data: { user1_id, user2_id } })
      jest.mocked(closeConversationRoom).mockImplementationOnce(() => {
        throw new Error("no socket server")
      })

      expect((await block(w)).status).toBe(500)

      expect(closeConversationRoom).toHaveBeenCalledWith(id)
      expect(await statusOf(w)).toBe("blocked")
      expect(await blocks(w)).toHaveLength(1)
      expect((await conversations(w)).map((c) => c.closed_reason)).toEqual(["block"])
      expect((await block(w)).status).toBe(200)
    })
  })
})
