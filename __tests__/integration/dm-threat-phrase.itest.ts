import { NextRequest } from "next/server"

/*
 * A threat phrase (`THREAT_PHRASES`) in a direct message, through the real
 * route against a real database: delivered, emitted, pushed and listed as any
 * message, and the person it was sent to can report it. The same line with a
 * slur is hidden, as a slur in a DM is. No model is asked about DM text.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
const mockPush = jest.fn(async () => undefined)
jest.mock("@/lib/push-notifications", () => ({ ...jest.requireActual("@/lib/push-notifications"), notifyPrivateMessage: (...a: unknown[]) => mockPush(...(a as [])) }))
const mockEmit = jest.fn()
jest.mock("@/lib/socket-server", () => ({ ...jest.requireActual("@/lib/socket-server"), emitPrivateMessage: (...a: unknown[]) => mockEmit(...a) }))

import { signAccessToken } from "@/lib/mobile-auth"
import { db, closeDb, makeUser, onboard, testId } from "./helpers"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const route = require("@/app/api/mobile/conversations/[conversationId]/messages/route") as
  typeof import("@/app/api/mobile/conversations/[conversationId]/messages/route")

const users: string[] = []
const conversations: string[] = []
const realFetch = global.fetch
const modelCalls: string[] = []

beforeAll(() => {
  jest.spyOn(global, "fetch").mockImplementation(async (input, init) => {
    if (String(input).startsWith("https://api.openai.com/")) modelCalls.push(String(input))
    return realFetch(input, init)
  })
})

afterAll(async () => {
  jest.restoreAllMocks()
  if (conversations.length) {
    await db.private_messages.deleteMany({ where: { conversation_id: { in: conversations } } })
    await db.private_conversations.deleteMany({ where: { id: { in: conversations } } })
  }
  if (users.length) await db.user.deleteMany({ where: { id: { in: users } } })
  await closeDb()
})

async function person(label: string) {
  const id = await makeUser(testId(label))
  users.push(id)
  await onboard(id)
  const user = await db.user.findUniqueOrThrow({ where: { id }, select: { email: true } })
  return { id, token: signAccessToken(id, user.email) }
}

async function pair() {
  const [a, b] = [await person("dmt_a"), await person("dmt_b")]
  const conversation = await db.private_conversations.create({
    data: { user1_id: a.id, user2_id: b.id, user1_pseudonym: "Quiet Otter", user2_pseudonym: "Amber Fox" },
  })
  conversations.push(conversation.id)
  return { a, b, conversationId: conversation.id }
}

const url = (conversationId: string) => `http://localhost/api/mobile/conversations/${conversationId}/messages`
const send = (conversationId: string, token: string, text: string) =>
  route.POST(new NextRequest(url(conversationId), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ text }) }), {
    params: Promise.resolve({ conversationId }),
  })
const list = async (conversationId: string, token: string) => {
  const res = await route.GET(new NextRequest(url(conversationId), { headers: { authorization: `Bearer ${token}` } }), { params: Promise.resolve({ conversationId }) })
  return JSON.stringify(await res.json())
}

beforeEach(() => {
  mockPush.mockClear()
  mockEmit.mockClear()
})

it.each([
  ["a threat phrase", "tujhe maar dunga"],
  ["an ordinary line (control)", "corner table is the best seat"],
])("delivers %s: stored as any message, emitted, pushed and listed for the recipient", async (_label, text) => {
  const { a, b, conversationId } = await pair()
  const res = await send(conversationId, a.token, text)
  expect([200, 201]).toContain(res.status)
  const row = await db.private_messages.findFirstOrThrow({ where: { conversation_id: conversationId }, select: { message_text: true, moderation_status: true } })
  expect(row).toEqual({ message_text: text, moderation_status: null })
  await new Promise((r) => setTimeout(r, 200))
  expect(mockEmit).toHaveBeenCalledTimes(1)
  expect(mockPush).toHaveBeenCalledTimes(1)
  expect(await list(conversationId, b.token)).toContain(text)
  expect(modelCalls).toEqual([])
})

it("hides the same line with a slur, as a slur in a DM is hidden: not emitted, not pushed, not listed", async () => {
  const { a, b, conversationId } = await pair()
  const text = "you retard, tujhe maar dunga"
  const res = await send(conversationId, a.token, text)
  expect([200, 201]).toContain(res.status)
  const row = await db.private_messages.findFirstOrThrow({ where: { conversation_id: conversationId }, select: { moderation_status: true } })
  expect(row).toEqual({ moderation_status: "hidden" })
  await new Promise((r) => setTimeout(r, 200))
  expect(mockEmit).not.toHaveBeenCalled()
  expect(mockPush).not.toHaveBeenCalled()
  expect(await list(conversationId, b.token)).not.toContain(text)
  expect(modelCalls).toEqual([])
})
