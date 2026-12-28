/**
 * A transaction is one connection, and a connection runs one query at a time: pg 8 queues a second one and prints a
 * deprecation warning, pg 9 refuses it. So whatever several reads answer together under a lock (whether two people may
 * meet, a wave's cap, a Mix's people) is asked there one read after the other (`readAll`).
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.NEXTAUTH_SECRET ??= "itest-one-query-secret-of-32-chars-xxxx"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { crewApartBetween } from "@/lib/crews/blocks"
import { settleCrew } from "@/lib/crews/sweep"
import { db } from "@/lib/db"
import { connectablePairs, mayConnect, pairIsLinked, requestFriend } from "@/lib/friends"
import { resetMemoryStore } from "@/lib/rate-limit-store"
import { roomHandle } from "@/lib/room-handle"
import { knownToEachOther, notStrangersTo, notStrangersToMany, recordEndedFriendship, strangersApartBetween } from "@/lib/room-people"

import { api, arrive, befriend, cleanupCrewWorld, crewOf, liveEvent, person } from "./crew-world"
import { startedWhileBusy } from "./one-query"

beforeEach(() => resetMemoryStore())
afterAll(cleanupCrewWorld)

// Prisma runs most of what one transaction starts together in turn by itself; not `findUnique`s of different shapes.
it("is seen when it happens: two started together on one transaction", async () => {
  const [where, select] = [{ id: "nobody" }, { id: true }]
  const overlapping = await startedWhileBusy(() => db.$transaction((tx) => Promise.all([tx.user.findUnique({ where, select }), tx.profiles.findUnique({ where, select })])))
  expect(overlapping).toEqual(["client: profiles.findUnique", expect.stringMatching(/^pg: /)])
  const ordered = await startedWhileBusy(() => db.$transaction((tx) => Promise.all([tx.user.findMany({ where, select }), tx.profiles.findMany({ where, select })])))
  expect(ordered).toContain("client: profiles.findMany")
  // The pool is many connections: together is right there.
  expect(await startedWhileBusy(() => Promise.all([db.user.findMany({ where, select }), db.profiles.findMany({ where, select })]))).toEqual([])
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

it("whether two are linked, and who is no stranger to whom", async () => {
  const [ana, ben, cam, dan] = [await person("oq-g"), await person("oq-h"), await person("oq-i"), await person("oq-j")]
  await befriend(ana, ben)
  await recordEndedFriendship(db, ana.id, cam.id)
  const answers: unknown[] = []
  const early = await startedWhileBusy(() =>
    db.$transaction(async (tx) => {
      answers.push([await pairIsLinked(tx, ana.id, ben.id), await pairIsLinked(tx, ana.id, dan.id)])
      answers.push(await notStrangersTo(ana.id, tx))
      answers.push(await notStrangersToMany([ana.id, dan.id], tx))
      answers.push([await knownToEachOther(ana.id, ben.id, tx), await knownToEachOther(cam.id, ana.id, tx), await knownToEachOther(ana.id, dan.id, tx)])
    })
  )
  const known = new Set([ben.id, cam.id])
  expect(answers).toEqual([[true, false], known, new Map([[ana.id, known], [dan.id, new Set<string>()]]), [true, true, false]])
  expect(early).toEqual([])
})

it("a wave, and the one that meets it", async () => {
  const [host, ana, ben] = [await person("oq-k"), await person("oq-l"), await person("oq-n")]
  const { eventId, occurrenceId } = await liveEvent(host.id)
  for (const p of [ana, ben]) await arrive(eventId, occurrenceId, p)

  const early = await startedWhileBusy(async () => {
    expect((await api.wave(ana, eventId, roomHandle(eventId, ben.id))).body.data).toEqual({ sent: true, mutual: false })
    expect((await api.wave(ben, eventId, roomHandle(eventId, ana.id))).body.data).toMatchObject({ sent: true, mutual: true })
  })
  expect(early).toEqual([])
})

it("two crews' waves, and the Mix they open", async () => {
  const [host, a1, a2, b1, b2] = [await person("oq-p"), await person("oq-q"), await person("oq-r"), await person("oq-s"), await person("oq-t")]
  const { eventId, occurrenceId } = await liveEvent(host.id)
  const [nebula, orbit] = [await crewOf(a1, [a2], "Nebula"), await crewOf(b1, [b2], "Orbit")]
  for (const p of [a1, a2, b1, b2]) await arrive(eventId, occurrenceId, p)

  let chatGroupId = ""
  const early = await startedWhileBusy(async () => {
    expect((await api.waveCrew(a1, eventId, orbit.crewId, nebula.crewId)).body.data).toMatchObject({ waved: true, blend: null })
    chatGroupId = (await api.waveCrew(b1, eventId, nebula.crewId, orbit.crewId)).body.data.blend.chatGroupId
  })
  expect(await db.chat_group_members.count({ where: { chat_group_id: chatGroupId } })).toBe(4)
  expect(early).toEqual([])
})

it("a member taken out of a crew, and a crew of one still waiting on its friends", async () => {
  const [owner, mate, cam] = [await person("oq-u"), await person("oq-v"), await person("oq-w")]
  const { crewId, roomId } = await crewOf(owner, [mate, cam])
  const waiting = (await api.create(owner, { name: "Slow Lot" })).body.data.crewId as string

  const early = await startedWhileBusy(async () => {
    expect((await api.remove(owner, crewId, roomHandle({ kind: "crew", groupId: roomId }, cam.id))).body.data).toEqual({ dissolved: false })
    expect(await settleCrew(waiting, { graceWhileInviting: true })).toEqual({ dissolved: false })
  })
  expect(await db.crew_members.count({ where: { crew_id: crewId } })).toBe(2)
  expect(early).toEqual([])
})
