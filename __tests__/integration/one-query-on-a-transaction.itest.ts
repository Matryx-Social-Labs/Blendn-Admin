/**
 * A transaction is one connection, and a connection runs one query at a time: pg 8 queues a second one and prints a
 * deprecation warning, pg 9 refuses it. So whether two people may meet, asked under a lock (a crew's invite, its accept
 * and its link, a friend request), is asked there one query after the other (`readAll`).
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.NEXTAUTH_SECRET ??= "itest-one-query-secret-of-32-chars-xxxx"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { Client } from "pg"

import { crewApartBetween } from "@/lib/crews/blocks"
import { connectablePairs, mayConnect, requestFriend } from "@/lib/friends"
import { resetMemoryStore } from "@/lib/rate-limit-store"
import { strangersApartBetween } from "@/lib/room-people"

import { api, befriend, cleanupCrewWorld, crewOf, person } from "./crew-world"
import { db } from "./helpers"

beforeEach(() => resetMemoryStore())
afterAll(cleanupCrewWorld)

/** The queries started, while `run` ran, on a connection that had not answered its last one. */
async function startedWhileBusy(run: () => Promise<unknown>): Promise<string[]> {
  const early: string[] = []
  const query = Client.prototype.query as (...args: unknown[]) => unknown
  const spy = jest.spyOn(Client.prototype, "query").mockImplementation(function (this: { _activeQuery: unknown; _queryQueue: unknown[] }, ...args: unknown[]) {
    if (this._activeQuery || this._queryQueue.length > 0) early.push((args[0] as { text?: string }).text ?? String(args[0]))
    return query.apply(this, args)
  } as never)
  try {
    await run()
  } finally {
    spy.mockRestore()
  }
  return early
}

// Prisma runs most of what one transaction starts together in turn by itself; not `findUnique`s of different shapes.
it("is seen when it happens: two started together on one transaction", async () => {
  const [where, select] = [{ id: "nobody" }, { id: true }]
  const early = await startedWhileBusy(() => db.$transaction((tx) => Promise.all([tx.user.findUnique({ where, select }), tx.profiles.findUnique({ where, select })])))
  expect(early).toHaveLength(1)
})

it("whether two may meet, share a crew or be friends", async () => {
  const [ana, ben] = [await person("oq-a"), await person("oq-b")]
  const answers: unknown[] = []
  const early = await startedWhileBusy(() =>
    db.$transaction(async (tx) => {
      answers.push((await strangersApartBetween([ana.id], [ben.id], tx)).size)
      answers.push((await crewApartBetween([ana.id], [ben.id], tx)).size)
      answers.push(await mayConnect(ana.id, ben.id, tx))
      answers.push((await connectablePairs(tx, [[ana.id, ben.id]])).size)
    })
  )
  expect(answers).toEqual([0, 0, true, 1])
  expect(early).toEqual([])
})

it("a crew's invite, its accept and its link", async () => {
  const [owner, mate, cam, dan] = [await person("oq-o"), await person("oq-m"), await person("oq-c"), await person("oq-d")]
  const { crewId } = await crewOf(owner, [mate])
  await befriend(owner, cam)

  const early = await startedWhileBusy(async () => {
    expect((await api.invite(owner, crewId, [cam.id])).status).toBe(200)
    expect((await api.join(cam, crewId)).status).toBe(200)
    const { token } = (await api.makeLink(owner, crewId)).body.data as { token: string }
    expect((await api.joinLink(dan, token)).status).toBe(200)
  })
  expect(await db.crew_members.count({ where: { crew_id: crewId } })).toBe(4)
  expect(early).toEqual([])
})

it("a friend request, and the one that meets it", async () => {
  const [ana, ben] = [await person("oq-e"), await person("oq-f")]
  const early = await startedWhileBusy(async () => {
    expect(await requestFriend(ana.id, ben.id, "link")).toBe("requested")
    expect(await requestFriend(ben.id, ana.id, "link")).toBe("friends")
  })
  expect(early).toEqual([])
})
