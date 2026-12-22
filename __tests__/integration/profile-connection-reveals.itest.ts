import { NextRequest } from "next/server"

/*
 * A profile's `connection` says who has revealed in your match, so the app's
 * one-sided copy is right ("They revealed. Reveal back?"). The flags are the
 * thread's own (`GET /conversations/:id`), and `connection` is still sent only
 * to a viewer who may already see who this is: the side that has not been
 * revealed to gets no `connection` at all, so nothing ties the pseudonym to
 * the person. Real route, real rows.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
import { signAccessToken } from "@/lib/mobile-auth"
import { conversationPair } from "@/lib/conversations"
import { cleanup, closeDb, db, makeUser, testId } from "./helpers"
// eslint-disable-next-line @typescript-eslint/no-require-imports
const userRoute = require("@/app/api/mobile/users/[userId]/route") as typeof import("@/app/api/mobile/users/[userId]/route")

const users: string[] = []
afterAll(async () => {
  await db.private_conversations.deleteMany({ where: { OR: [{ user1_id: { in: users } }, { user2_id: { in: users } }] } })
  await cleanup(users, [])
  await closeDb()
})

async function person(label: string) {
  const id = await makeUser(testId(label))
  users.push(id)
  await db.profiles.upsert({ where: { id }, create: { id, name: `Person ${label}`, onboarded: true }, update: {} })
  return id
}

async function card(viewer: string, subject: string) {
  const { email } = await db.user.findUniqueOrThrow({ where: { id: viewer }, select: { email: true } })
  const res = await userRoute.GET(
    new NextRequest(`http://localhost/api/mobile/users/${subject}`, { headers: { authorization: `Bearer ${signAccessToken(viewer, email)}` } }),
    { params: Promise.resolve({ userId: subject }) }
  )
  expect(res.status).toBe(200)
  return (await res.json()).data as { identityVisible: boolean; connection?: Record<string, unknown> }
}

it("a match's profile names nobody and carries no connection, one-sided or swapped; an accepted request's reads both (identity model)", async () => {
  const ana = await person("pcr-ana")
  const ben = await person("pcr-ben")
  const [user1_id, user2_id] = conversationPair(ana, ben)
  const anaIs1 = user1_id === ana
  const convo = await db.private_conversations.create({
    data: {
      user1_id,
      user2_id,
      user1_pseudonym: "Quiet Otter",
      user2_pseudonym: "Amber Fox",
      // Ben has tapped Swap names; Ana has not.
      user1_revealed: !anaIs1,
      user2_revealed: anaIs1,
    },
  })

  for (const [viewer, target] of [[ana, ben], [ben, ana]]) {
    const seen = await card(viewer, target)
    expect(seen.identityVisible).toBe(false)
    expect(seen).not.toHaveProperty("connection")
  }

  // Swapped: first name and photo in the chat, still nothing on the profile.
  await db.private_conversations.update({ where: { id: convo.id }, data: { user1_revealed: true, user2_revealed: true } })
  expect((await card(ben, ana)).identityVisible).toBe(false)

  // Control: the same pair with a conversation that never was pseudonymous.
  await db.private_conversations.update({ where: { id: convo.id }, data: { user1_pseudonym: null, user2_pseudonym: null } })
  expect((await card(ben, ana)).connection).toMatchObject({ conversationId: convo.id, youRevealed: true, theyRevealed: true })
})

describe("a request between you, from the caller's side", () => {
  const asked = (from: string, to: string, standing: "pending" | "accepted" | "declined" | "blocked") =>
    db.message_requests.create({ data: { sender_id: from, recipient_id: to, message: "coffee?", status: standing } })
  /** Friends, so each may see who the other is; no conversation. */
  async function pair(label: string) {
    const [ana, ben] = [await person(`${label}-ana`), await person(`${label}-ben`)]
    const [user1_id, user2_id] = conversationPair(ana, ben)
    await db.friendships.create({ data: { user1_id, user2_id } })
    return [ana, ben]
  }
  const reads = async (viewer: string, subject: string) => (await card(viewer, subject)).connection?.request

  // A no is not told (SCRUM-621): the sender's own request reads the same until it is accepted.
  it.each([
    ["pending", "sent", "received"],
    ["declined", "sent", null],
    ["blocked", "sent", null],
    ["accepted", null, null],
  ] as const)("a %s one reads %s to its sender and %s to its recipient", async (standing, sender, recipient) => {
    const [ana, ben] = await pair(`pcr-${standing}`)
    await asked(ana, ben, standing)
    expect([await reads(ana, ben), await reads(ben, ana)]).toEqual([sender, recipient])
  })

  it("theirs waiting for an answer comes before yours that they declined", async () => {
    const [ana, ben] = await pair("pcr-both")
    await asked(ana, ben, "declined")
    await asked(ben, ana, "pending")
    expect([await reads(ana, ben), await reads(ben, ana)]).toEqual(["received", "sent"])
  })
})
