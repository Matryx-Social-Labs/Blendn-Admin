/**
 * A member who leaves a crew and comes back, by an invite or by a link, keeps
 * the state they had in the crew's room (`admitLocked`, lib/crews/crews.ts): an
 * automatic mute ends on its own clock, at the first read or send after its
 * hour, and a member who was not muted may write at once. An event's room:
 * mute-survives-leave.itest.ts.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.NEXTAUTH_SECRET ??= "itest-crew-rejoin-secret-of-32-characters"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { checkAndAutoMute } from "@/lib/moderation/actions"
import { AUTO_MUTE_HIDDEN_COUNT, AUTO_MUTE_WINDOW_MS } from "@/lib/moderation/config"
import { resetMemoryStore } from "@/lib/rate-limit-store"

import { db } from "./helpers"
import { api, cleanupCrewWorld, crewOf, person } from "./crew-world"

beforeEach(() => resetMemoryStore())
afterAll(() => cleanupCrewWorld())

/** A crew of three, so it goes on while the member is away. */
async function crew() {
  const [owner, mate, member] = await Promise.all(["own", "mate", "member"].map((l) => person(`rejoin-${l}`)))
  const { crewId, roomId } = await crewOf(owner, [mate, member])
  return { owner, member, crewId, roomId, row: { chat_group_id: roomId, user_id: member.id } }
}
type Crew = Awaited<ReturnType<typeof crew>>

const seat = (c: Crew) =>
  db.chat_group_members.findUniqueOrThrow({
    where: { chat_group_id_user_id: c.row },
    select: { status: true, muted_at: true, left_at: true },
  })

const written = (c: Crew, content: string) => db.chat_messages.count({ where: { ...c.row, content } })

const leave = async (c: Crew) => {
  expect((await api.remove(c.member, c.crewId, c.member.id)).body.data).toEqual({ dissolved: false })
  expect((await seat(c)).status).toBe("left")
}

/** Enough hidden lines within the hour, and the mute the pipeline writes for them. */
async function mute(c: Crew) {
  const line = await db.chat_messages.create({
    data: { ...c.row, content: "a hidden line", moderation_status: "hidden", deleted_at: new Date() },
  })
  await db.moderation_flags.createMany({
    data: Array.from({ length: AUTO_MUTE_HIDDEN_COUNT }, () => ({
      ...c.row,
      message_id: line.id,
      source: "auto_keyword" as const,
      auto_action: "hidden" as const,
      confidence: 0.95,
      categories: {},
    })),
  })
  await checkAndAutoMute(c.member.id, c.roomId)
}

const WAYS_BACK = [
  [
    "an invite",
    async (c: Crew) => {
      expect((await api.invite(c.owner, c.crewId, [c.member.id])).status).toBe(200)
      return api.join(c.member, c.crewId)
    },
  ],
  ["a link", async (c: Crew) => api.joinLink(c.member, (await api.makeLink(c.owner, c.crewId)).body.data.token)],
] as const

describe.each(WAYS_BACK)("a member back in their crew by %s", (_way, comeBack) => {
  it("keeps an automatic mute until its hour is up, then may write", async () => {
    const c = await crew()
    await mute(c)
    const { muted_at } = await seat(c)
    expect(muted_at).toEqual(expect.any(Date))
    await leave(c)

    expect((await comeBack(c)).status).toBe(200)
    expect(await seat(c)).toEqual({ status: "muted", muted_at, left_at: null })
    expect((await api.read(c.member, c.roomId)).body.data.write).toMatchObject({ allowed: false, reason: "muted", mutedBy: "auto" })
    expect(await api.send(c.member, c.roomId, "inside the hour")).toMatchObject({ status: 403, body: { errorCode: "USER_MUTED", mutedBy: "auto" } })
    expect(await written(c, "inside the hour")).toBe(0)

    // The hour passes: the same hidden lines, now older than the window.
    await db.moderation_flags.updateMany({ where: c.row, data: { created_at: new Date(Date.now() - AUTO_MUTE_WINDOW_MS - 60_000) } })
    expect((await api.send(c.member, c.roomId, "after the hour")).status).toBe(201)
    expect(await written(c, "after the hour")).toBe(1)
    expect(await seat(c)).toEqual({ status: "active", muted_at: null, left_at: null })
  })

  it("may write at once when they were not muted", async () => {
    const c = await crew()
    await leave(c)

    expect((await comeBack(c)).status).toBe(200)
    // Read before the send: a send lifts an automatic mute that has run out.
    expect(await seat(c)).toEqual({ status: "active", muted_at: null, left_at: null })
    expect((await api.send(c.member, c.roomId, "back again")).status).toBe(201)
    expect(await written(c, "back again")).toBe(1)
  })
})
