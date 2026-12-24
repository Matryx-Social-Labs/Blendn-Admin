/**
 * Crews, their waves, their Mixes and their invites when somebody on one side
 * has reported somebody on the other (SCRUM-1631).
 *
 * A report makes no meeting, and it tells nobody that it exists:
 *
 * - a wave or a like across it is answered as any is, and kept, but no Mix is
 *   made and the other side is shown nothing of a wave made after it;
 * - what the other side was shown before stays with everybody but the one who
 *   reported, whose own lists leave the crew out;
 * - a Mix that is open stays open. A name given in it before the report stays
 *   given; one given after reads, to the other of the two, as kept private;
 * - a crew invite or a crew's link across it answers as one across a block,
 *   and friends stay friends.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.NEXTAUTH_SECRET ??= "itest-crews-report-secret-of-32-chars-xx"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { resetMemoryStore } from "@/lib/rate-limit-store"
import { roomHandle } from "@/lib/room-handle"

import { api, arrive, befriend, call, cleanupCrewWorld, crewOf, liveEvent, oldLike, person, routes, socketHarness, until, type Person } from "./crew-world"
import { db } from "./helpers"
import { sqlCounter } from "./sql-count"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const feed = require("@/app/api/mobile/notifications/route") as typeof import("@/app/api/mobile/notifications/route")

const UNKNOWN_LINK = "AAAAAAAAAAAAAAAAAAAAAA"

const sockets = socketHarness()
beforeEach(() => resetMemoryStore())
beforeAll(() => sockets.start())
afterAll(async () => {
  await sockets.stop()
  await cleanupCrewWorld()
})

const report = (by: Person, about: Person) => db.user_reports.create({ data: { reporter_id: by.id, reported_id: about.id, reason: "harassment" } })
/** Who reported whom, across the two sides. */
const EITHER_WAY = [
  ["somebody on their side reported one of ours", (ours: Person, theirs: Person) => report(theirs, ours)],
  ["one of ours reported somebody on their side", (ours: Person, theirs: Person) => report(ours, theirs)],
] as const

interface Crew {
  crewId: string
  roomId: string
  people: Person[]
}

/** One live event: three crews of two and one person open to joining a crew, everybody here. */
async function room(label: string) {
  const host = await person(`${label}-host`)
  const { eventId, occurrenceId } = await liveEvent(host.id)
  const make = async (tag: string, name: string): Promise<Crew> => {
    const people = await Promise.all([0, 1].map((i) => person(`${label}-${tag}${i}`, `${name}person${i} Rao`)))
    const crew = await crewOf(people[0], [people[1]], name)
    await db.crews.update({ where: { id: crew.crewId }, data: { open_to_solo: true, intent: ["friendship"] } })
    for (const p of people) await arrive(eventId, occurrenceId, p)
    return { ...crew, people }
  }
  const [nebula, orbit, comet] = [await make("n", "Nebula"), await make("o", "Orbit"), await make("c", "Comet")]
  const meera = await person(`${label}-meera`, "Meera Iyer")
  await arrive(eventId, occurrenceId, meera)
  await api.prefs(meera, eventId, { openToCrews: true })
  return { eventId, occurrenceId, nebula, orbit, comet, meera, handle: roomHandle(eventId, meera.id) }
}
type Room = Awaited<ReturnType<typeof room>>

const wave = (w: Room, from: Crew, to: Crew) => api.waveCrew(from.people[0], w.eventId, to.crewId, from.crewId)
/** The Mix two crews make by waving at each other. */
async function mix(w: Room, a: Crew, b: Crew) {
  await wave(w, a, b)
  return (await wave(w, b, a)).body.data.blend as { blendId: string; chatGroupId: string }
}
const mixesOf = ({ crewId }: Crew) => db.blends.count({ where: { OR: [{ a_crew_id: crewId }, { b_crew_id: crewId }] } })
/** What a crew's own chat says of waves: `crew_wave` it made, `crew_waved` it was told of. */
const saidIn = async ({ roomId }: Crew, kind: "crew_wave" | "crew_waved") =>
  (await db.chat_messages.findMany({ where: { chat_group_id: roomId, metadata: { path: ["kind"], equals: kind } }, orderBy: { created_at: "asc" }, select: { content: true } })).map((m) => m.content)

/** Whether each wave a crew's chat was told of is marked as answered, as its history says it. */
const answeredIn = async (as: Person, { roomId }: Crew) =>
  ((await api.read(as, roomId)).body.data.messages as { metadata: { kind?: string } | null; answered?: boolean }[])
    .filter((m) => m.metadata?.kind === "crew_waved")
    .map((m) => m.answered)

/** Somebody's bell row of one kind, as the bell shows it. */
const bell = async (p: Person, kind: "crew_invite" | "blend") =>
  ((await call(feed.GET, "/api/mobile/notifications", p)).body.data.notifications as { kind: string; display?: { title?: string; context?: string }; open?: boolean }[]).find((n) => n.kind === kind)

interface Card {
  crewId: string
  name: string
  youWaved: boolean
  wavedAtYou: boolean
}
const cards = async (as: Person, w: Room) => (await api.atEvent(as, w.eventId)).body.data as { crews: Card[]; total: number }
const card = async (as: Person, w: Room, of: Crew) => (await cards(as, w)).crews.find((c) => c.crewId === of.crewId)
/** The crews on somebody's list, by name; its total never says there is one more. */
async function crewsSeen(as: Person, w: Room) {
  const { crews, total } = await cards(as, w)
  expect(total).toBe(crews.length)
  return crews.map((c) => c.name).sort()
}
/** The crews that waved at one person, as their room's list and Banter say it. */
async function wavesSeen(as: Person, w: Room) {
  const list = (await api.waves(as, w.eventId)).body.data as { crewTotal: number; crewWaves: { name: string; wavedBack: boolean }[] }
  expect(list.crewTotal).toBe(list.crewWaves.length)
  const { crewRooms } = (await api.wavesWaiting(as)).body.data as { crewRooms: { eventId: string; waiting: number }[] }
  expect(crewRooms.find((r) => r.eventId === w.eventId)?.waiting ?? 0).toBe(list.crewWaves.filter((c) => !c.wavedBack).length)
  return list.crewWaves.map((c) => c.name).sort()
}
const STOOD = { status: 200, body: expect.objectContaining({ data: { sent: true, mutual: false } }) }

describe("a crew's wave at a crew", () => {
  it.each(EITHER_WAY)("is answered, and kept, as any wave when %s, and the other crew is told nothing", async (_, file) => {
    const w = await room("rx-cc")
    await file(w.nebula.people[1], w.orbit.people[1])
    const hears = async (crew: Crew) => {
      const listener = await sockets.online(crew.people[0])
      expect(await sockets.joins(listener, crew.roomId)).toBe(true)
      return listener.heard.message
    }
    const [atOrbit, atComet] = [await hears(w.orbit), await hears(w.comet)]

    const waved = await wave(w, w.nebula, w.orbit)
    expect(waved).toEqual(await wave(w, w.nebula, w.comet))
    expect(waved).toMatchObject({ status: 200, body: { data: { liked: true, waved: true, blend: null } } })
    // To the crew that waved nothing differs: its chat says so, and its card.
    expect(await saidIn(w.nebula, "crew_wave")).toEqual(["waved at Orbit for the crew", "waved at Comet for the crew"])
    expect(await card(w.nebula.people[0], w, w.orbit)).toMatchObject({ youWaved: true })

    expect(await until(() => atComet.length > 0)).toBe(true)
    expect(atOrbit).toEqual([])
    expect(await saidIn(w.comet, "crew_waved")).toEqual(["Nebula waved at your crew"])
    expect(await saidIn(w.orbit, "crew_waved")).toEqual([])
    expect(await card(w.comet.people[0], w, w.nebula)).toMatchObject({ wavedAtYou: true })
    expect(await card(w.orbit.people[0], w, w.nebula)).toMatchObject({ wavedAtYou: false })
  })

  it.each(EITHER_WAY)("met by one back makes no Mix when %s; a like from before met by a wave makes none either", async (_, file) => {
    const w = await room("rx-back")
    await file(w.nebula.people[1], w.orbit.people[1])
    await wave(w, w.nebula, w.orbit)
    await wave(w, w.nebula, w.comet)

    expect(await wave(w, w.orbit, w.nebula)).toMatchObject({ status: 200, body: { data: { liked: true, waved: true, blend: null } } })
    expect(await saidIn(w.nebula, "crew_waved")).toEqual([])
    expect(await mixesOf(w.orbit)).toBe(0)
    expect((await wave(w, w.comet, w.nebula)).body.data.blend).toEqual({ blendId: expect.any(String), chatGroupId: expect.any(String) })

    await file(w.comet.people[1], w.orbit.people[0])
    await oldLike(w.occurrenceId, w.comet.people[0], w.comet.crewId, { to_crew_id: w.orbit.crewId })
    expect(await wave(w, w.orbit, w.comet)).toMatchObject({ status: 200, body: { data: { liked: true, waved: true, blend: null } } })
    expect(await mixesOf(w.orbit)).toBe(0)
    expect(await db.notifications.count({ where: { user_id: { in: w.orbit.people.map((p) => p.id) }, kind: "blend" } })).toBe(0)
  })

  it.each(EITHER_WAY)("a like from before is not told either when it becomes a wave after %s", async (_, file) => {
    const w = await room("rx-up")
    await oldLike(w.occurrenceId, w.nebula.people[0], w.nebula.crewId, { to_crew_id: w.orbit.crewId })
    await file(w.nebula.people[1], w.orbit.people[1])

    expect(await wave(w, w.nebula, w.orbit)).toMatchObject({ status: 200, body: { data: { liked: true, waved: true, blend: null } } })
    expect(await card(w.nebula.people[0], w, w.orbit)).toMatchObject({ youWaved: true })
    expect(await saidIn(w.nebula, "crew_wave")).toEqual(["waved at Orbit for the crew"])
    expect(await card(w.orbit.people[0], w, w.nebula)).toMatchObject({ wavedAtYou: false })
    expect(await saidIn(w.orbit, "crew_waved")).toEqual([])
  })

  it.each(EITHER_WAY)("shown before %s stays shown, and a wave back to it makes no Mix", async (_, file) => {
    const w = await room("rx-old")
    await wave(w, w.nebula, w.orbit)
    await file(w.nebula.people[1], w.orbit.people[1])

    expect(await card(w.orbit.people[0], w, w.nebula)).toMatchObject({ wavedAtYou: true })
    // The line in the crew's own chat is there for both of them, the one with the report too.
    for (const p of w.orbit.people) {
      const { messages } = (await api.read(p, w.orbit.roomId)).body.data as { messages: { content: string }[] }
      expect(messages.map((m) => m.content)).toContain("Nebula waved at your crew")
    }
    expect(await answeredIn(w.orbit.people[0], w.orbit)).toEqual([false])
    expect(await wave(w, w.orbit, w.nebula)).toMatchObject({ status: 200, body: { data: { liked: true, waved: true, blend: null } } })
    expect(await answeredIn(w.orbit.people[0], w.orbit)).toEqual([true])
    expect(await mixesOf(w.orbit)).toBe(0)
  })

  it.each(EITHER_WAY)("is told apart for each of two crews one person is in, when %s in one of them", async (_, file) => {
    const w = await room("rx-two")
    const both = w.orbit.people[0]
    await befriend(w.comet.people[0], both)
    await api.invite(w.comet.people[0], w.comet.crewId, [both.id])
    expect((await api.join(both, w.comet.crewId)).status).toBe(200)
    await file(w.nebula.people[1], w.comet.people[1])

    await wave(w, w.nebula, w.comet)
    expect(await card(both, w, w.nebula)).toMatchObject({ wavedAtYou: false })
    await wave(w, w.nebula, w.orbit)
    expect(await card(both, w, w.nebula)).toMatchObject({ wavedAtYou: true })
  })

  it("makes a Mix as ever when only a message was reported, not the person who wrote it", async () => {
    const w = await room("rx-msg")
    expect((await api.send(w.orbit.people[1], w.orbit.roomId)).status).toBe(201)
    const said = await db.chat_messages.findFirstOrThrow({ where: { user_id: w.orbit.people[1].id }, select: { id: true } })
    await db.message_reports.create({ data: { reporter_id: w.nebula.people[1].id, message_id: said.id, message_type: "group", reason: "harassment" } })

    expect(await mix(w, w.nebula, w.orbit)).toEqual({ blendId: expect.any(String), chatGroupId: expect.any(String) })
  })

  it("leaves a Mix that is open already open, for everybody in it", async () => {
    const w = await room("rx-open")
    const open = await mix(w, w.nebula, w.orbit)
    const two = [w.nebula.people[1], w.orbit.people[1]]
    const bells = () => Promise.all(two.map((p) => bell(p, "blend")))
    expect(await until(async () => (await bells()).every(Boolean))).toBe(true)
    const before = await bells()
    for (const row of before) expect(row).toMatchObject({ display: { context: expect.stringContaining(" × ") } })
    await report(two[0], two[1])

    expect(await bells()).toEqual(before)
    expect((await wave(w, w.nebula, w.orbit)).body.data.blend).toEqual(open)
    for (const p of [...w.nebula.people, ...w.orbit.people]) expect((await api.send(p, open.chatGroupId)).status).toBe(201)
  })
})

it("a crew is off the list of the one who reported somebody in it, and off nobody else's", async () => {
  const w = await room("rx-list")
  await report(w.nebula.people[1], w.orbit.people[1])
  await report(w.meera, w.comet.people[0])

  expect(await crewsSeen(w.nebula.people[1], w)).toEqual(["Comet"])
  expect(await crewsSeen(w.nebula.people[0], w)).toEqual(["Comet", "Orbit"])
  for (const p of w.orbit.people) expect(await crewsSeen(p, w)).toEqual(["Comet", "Nebula"])
  expect(await crewsSeen(w.meera, w)).toEqual(["Nebula", "Orbit"])
  for (const p of w.comet.people) expect(await crewsSeen(p, w)).toEqual(["Nebula", "Orbit"])
})

describe("a crew and one person", () => {
  it.each(EITHER_WAY)("the crew's wave is answered as any wave when %s, and she is shown nothing of it", async (_, file) => {
    const w = await room("rx-cp")
    await file(w.nebula.people[1], w.meera)
    const meera = await sockets.online(w.meera)
    const pings: string[] = []
    meera.socket.on("room:crew_wave", (p: { fromCrewId: string }) => pings.push(p.fromCrewId))

    const answers = []
    for (const crew of [w.nebula, w.orbit]) {
      answers.push(await api.wave(crew.people[0], w.eventId, w.handle, crew.crewId))
      expect(await db.crew_likes.count({ where: { from_crew_id: crew.crewId, to_user_id: w.meera.id, is_wave: true } })).toBe(1)
    }
    expect(answers[0]).toEqual(STOOD)
    expect(answers[0]).toEqual(answers[1])
    expect(await until(() => pings.length > 0)).toBe(true)
    expect(pings).toEqual([w.orbit.crewId])
    expect(await wavesSeen(w.meera, w)).toEqual(["Orbit"])
    // Off her list only when the report is hers: otherwise the crew is there, and has not waved.
    const herOwn = (await db.user_reports.count({ where: { reporter_id: w.meera.id } })) > 0
    expect(await card(w.meera, w, w.nebula)).toEqual(herOwn ? undefined : expect.objectContaining({ wavedAtYou: false }))
    expect(await card(w.meera, w, w.orbit)).toMatchObject({ wavedAtYou: true })
  })

  it.each(EITHER_WAY)("her wave is answered as any wave when %s, the crew is told nothing, and its wave back makes no Mix", async (_, file) => {
    const w = await room("rx-pc")
    await file(w.meera, w.nebula.people[1])

    const waved = await api.waveCrew(w.meera, w.eventId, w.nebula.crewId)
    expect(waved).toEqual(await api.waveCrew(w.meera, w.eventId, w.orbit.crewId))
    expect(waved).toMatchObject({ status: 200, body: { data: { liked: true, waved: true, blend: null } } })
    expect(await saidIn(w.nebula, "crew_waved")).toEqual([])
    expect(await saidIn(w.orbit, "crew_waved")).toHaveLength(1)

    expect(await api.wave(w.nebula.people[0], w.eventId, w.handle, w.nebula.crewId)).toEqual(STOOD)
    await api.wave(w.orbit.people[0], w.eventId, w.handle, w.orbit.crewId)
    expect([await mixesOf(w.nebula), await mixesOf(w.orbit)]).toEqual([0, 1])
  })

  it.each(EITHER_WAY)("a Mix of the two that is open is handed back to either side's next wave when %s", async (_, file) => {
    const w = await room("rx-cpm")
    const hers = () => api.waveCrew(w.meera, w.eventId, w.nebula.crewId)
    const theirs = () => api.wave(w.nebula.people[0], w.eventId, w.handle, w.nebula.crewId)
    await hers()
    await theirs()
    const before = [await hers(), await theirs()]
    expect(before[1]).toMatchObject({ status: 200, body: { data: { sent: true, mutual: true, blend: { blendId: expect.any(String) } } } })
    await file(w.meera, w.nebula.people[1])

    expect([await hers(), await theirs()]).toEqual(before)
  })

  it.each(EITHER_WAY)("her wave from before %s reads, once the crew waved back, as that of somebody no longer open to crews", async (_, file) => {
    const answeredAfter = async (w: Room, before: () => Promise<unknown>) => {
      await api.waveCrew(w.meera, w.eventId, w.nebula.crewId)
      await before()
      expect(await api.wave(w.nebula.people[0], w.eventId, w.handle, w.nebula.crewId)).toEqual(STOOD)
      expect(await mixesOf(w.nebula)).toBe(0)
      return answeredIn(w.nebula.people[0], w.nebula)
    }
    const [w, plain] = [await room("rx-pca"), await room("rx-pcb")]
    expect(await answeredAfter(plain, () => api.prefs(plain.meera, plain.eventId, { openToCrews: false }))).toEqual([false])
    expect(await answeredAfter(w, () => file(w.meera, w.nebula.people[1]))).toEqual([false])
  })

  it("a wave she was shown before somebody in the crew reported her stays, and hers back makes no Mix", async () => {
    const w = await room("rx-cpo")
    await api.wave(w.nebula.people[0], w.eventId, w.handle, w.nebula.crewId)
    await report(w.nebula.people[1], w.meera)

    expect(await wavesSeen(w.meera, w)).toEqual(["Nebula"])
    expect(await card(w.meera, w, w.nebula)).toMatchObject({ wavedAtYou: true })
    expect(await api.waveCrew(w.meera, w.eventId, w.nebula.crewId)).toMatchObject({ status: 200, body: { data: { liked: true, waved: true, blend: null } } })
    expect(await mixesOf(w.nebula)).toBe(0)
  })

  it("a wave of theirs from an earlier night keeps its place when tonight's was made after somebody in the crew reported her", async () => {
    const w = await room("rx-cpn")
    const NIGHT_MS = 24 * 60 * 60 * 1000
    const then = new Date(Date.now() - 3 * NIGHT_MS)
    const night = await db.event_occurrences.create({
      data: { event_id: w.eventId, occurs_on: new Date(then.toISOString().slice(0, 10)), start_time: then, end_time: new Date(then.getTime() + NIGHT_MS / 8) },
    })
    await db.crew_likes.create({
      data: { occurrence_id: night.id, from_crew_id: w.nebula.crewId, to_user_id: w.meera.id, liked_by_user_id: w.nebula.people[0].id, is_wave: true, created_at: then },
    })
    await report(w.nebula.people[1], w.meera)
    await api.wave(w.nebula.people[0], w.eventId, w.handle, w.nebula.crewId)

    const { crewWaves } = (await api.waves(w.meera, w.eventId)).body.data as { crewWaves: { name: string; wavedAt: string }[] }
    expect(crewWaves.map((c) => [c.name, c.wavedAt])).toEqual([["Nebula", then.toISOString()]])
  })

  it("her rooms come by the newest wave she is shown, not by one she is not", async () => {
    const [w, later] = [await room("rx-ord"), await room("rx-ord2")]
    await report(w.orbit.people[1], w.meera)
    const MINUTE_MS = 60_000
    const at = (minutes: number) => new Date(Date.now() + minutes * MINUTE_MS)
    for (const [r, crew, when] of [[w, w.nebula, at(1)], [later, later.nebula, at(2)], [w, w.orbit, at(3)]] as const) {
      const { id } = await db.event_occurrences.findFirstOrThrow({ where: { event_id: r.eventId }, select: { id: true } })
      await db.crew_likes.create({
        data: { occurrence_id: id, from_crew_id: crew.crewId, to_user_id: w.meera.id, liked_by_user_id: crew.people[0].id, is_wave: true, created_at: when },
      })
    }

    const counter = sqlCounter()
    const { result, sql } = await counter.during(() => api.wavesWaiting(w.meera)).finally(counter.stop)
    const { crewRooms } = result.body.data as { crewRooms: { eventId: string; waiting: number }[] }
    expect(crewRooms.map((r) => [r.eventId, r.waiting])).toEqual([[later.eventId, 1], [w.eventId, 1]])
    // Whom she never sees is the same in every room: read once, however many there are.
    expect(sql.filter((q) => q.includes("SELECT reported_id FROM user_reports"))).toHaveLength(1)
  })

  it("a wave she was shown is off her lists once she reported somebody in the crew", async () => {
    const w = await room("rx-cpr")
    for (const crew of [w.nebula, w.orbit]) await api.wave(crew.people[0], w.eventId, w.handle, crew.crewId)
    await report(w.meera, w.nebula.people[1])

    expect(await wavesSeen(w.meera, w)).toEqual(["Orbit"])
  })
})

describe("a name given in a Mix", () => {
  interface Side {
    mine: boolean
    people: { name: string | null }[]
  }
  /** The other side of a Mix as one person is shown it, without what differs between any two Mixes: ids, seeds and pseudonyms. */
  async function otherSide(viewer: Person, blendId: string) {
    const { blends } = (await api.blends(viewer)).body.data as { blends: { blendId: string; sides: Side[] }[] }
    const side = blends.find((b) => b.blendId === blendId)!.sides.find((s) => !s.mine)!
    const people = side.people.map((p) => ({ ...p, userId: "", pseudonym: "" })).sort((a, b) => String(a.name).localeCompare(String(b.name)))
    return { ...side, crewId: "", emblemSeed: "", people }
  }

  it.each(EITHER_WAY)("after %s reads to the other of the two as one kept private, field for field", async (_, file) => {
    const [w, plain] = [await room("rx-nm"), await room("rx-np")]
    const [across, ordinary] = [await mix(w, w.nebula, w.orbit), await mix(plain, plain.nebula, plain.orbit)]
    await file(w.nebula.people[1], w.orbit.people[1])
    await api.settings(plain.nebula.people[1], plain.nebula.crewId, true)
    for (const [r, m] of [[w, across], [plain, ordinary]] as const) expect((await api.reveal(r.nebula.people[0], m.blendId)).status).toBe(200)

    const seen = await otherSide(w.orbit.people[1], across.blendId)
    expect(seen).toEqual(await otherSide(plain.orbit.people[1], ordinary.blendId))
    expect(seen).toMatchObject({ count: 2, revealed: 1, keptPrivate: 1, revealedCount: 1, privateCount: 1 })
    expect(seen.people.map((p) => p.name)).toEqual(["Nebulaperson0", null])
    // The others in the Mix are shown both names.
    expect((await otherSide(w.orbit.people[0], across.blendId)).people.map((p) => p.name)).toEqual(["Nebulaperson0", "Nebulaperson1"])
  })

  it.each(EITHER_WAY)("before %s stays shown", async (_, file) => {
    const w = await room("rx-nb")
    const { blendId } = await mix(w, w.nebula, w.orbit)
    await api.reveal(w.nebula.people[0], blendId)
    await file(w.nebula.people[1], w.orbit.people[1])

    const seen = await otherSide(w.orbit.people[1], blendId)
    expect(seen).toMatchObject({ revealed: 2, keptPrivate: 0 })
    expect(seen.people.map((p) => p.name)).toEqual(["Nebulaperson0", "Nebulaperson1"])
  })

  it("between two reports is after the first of them: the later one does not count", async () => {
    const w = await room("rx-n2")
    const { blendId } = await mix(w, w.nebula, w.orbit)
    await report(w.nebula.people[1], w.orbit.people[1])
    await api.reveal(w.nebula.people[0], blendId)
    await report(w.orbit.people[1], w.nebula.people[1])

    expect((await otherSide(w.orbit.people[1], blendId)).people.map((p) => p.name)).toEqual(["Nebulaperson0", null])
  })

  it.each(EITHER_WAY)("by one person, after %s, reads to that one as not given yet", async (_, file) => {
    const w = await room("rx-n1")
    await api.waveCrew(w.meera, w.eventId, w.nebula.crewId)
    await api.wave(w.nebula.people[0], w.eventId, w.handle, w.nebula.crewId)
    const { id } = await db.blends.findFirstOrThrow({ where: { a_crew_id: w.nebula.crewId, b_user_id: w.meera.id }, select: { id: true } })
    await file(w.meera, w.nebula.people[1])
    const before = await otherSide(w.nebula.people[1], id)
    expect(before).toMatchObject({ count: 1, revealed: 0, keptPrivate: 0 })

    expect((await api.reveal(w.meera, id)).status).toBe(200)
    expect(await otherSide(w.nebula.people[1], id)).toEqual(before)
    expect(await otherSide(w.nebula.people[0], id)).toMatchObject({ revealed: 1, people: [{ name: "Meera" }] })
  })
})

describe("coming into a crew", () => {
  /** A crew of two, and two friends of its owner's who are not in it. */
  async function crewWithFriends(label: string) {
    const [owner, mate, cam, dan] = [await person(`${label}-o`), await person(`${label}-m`), await person(`${label}-c`), await person(`${label}-d`)]
    const { crewId } = await crewOf(owner, [mate], "Saturday Lot")
    await befriend(owner, cam, dan)
    return { crewId, owner, mate, cam, dan }
  }
  const invitesOf = async (p: Person) =>
    ((await call(routes.crews.GET, "/api/mobile/crews", p)).body.data.invites as { crewId: string }[]).map((i) => i.crewId)

  it.each(EITHER_WAY)("an invite is answered as sent when %s, and is not made", async (_, file) => {
    const c = await crewWithFriends("rx-inv")
    await file(c.cam, c.mate)

    expect(await api.invite(c.owner, c.crewId, [c.cam.id])).toEqual(await api.invite(c.owner, c.crewId, [c.dan.id]))
    expect(await invitesOf(c.dan)).toEqual([c.crewId])
    expect(await invitesOf(c.cam)).toEqual([])
    expect(await db.crew_invites.count({ where: { crew_id: c.crewId, invited_user_id: c.cam.id } })).toBe(0)
  })

  it.each(EITHER_WAY)("an invite sent before %s is off the list and the bell, and answers as none", async (_, file) => {
    const c = await crewWithFriends("rx-acc")
    await api.invite(c.owner, c.crewId, [c.cam.id])
    expect(await until(async () => (await bell(c.cam, "crew_invite")) !== undefined)).toBe(true)
    expect(await bell(c.cam, "crew_invite")).toMatchObject({ open: true, display: { title: "Crew invite: Saturday Lot" } })
    await file(c.cam, c.mate)

    expect(await invitesOf(c.cam)).toEqual([])
    const row = await bell(c.cam, "crew_invite")
    expect(row).toMatchObject({ open: false })
    expect(JSON.stringify(row)).not.toContain("Saturday Lot")
    const refused = await api.join(c.cam, c.crewId)
    expect(refused).toEqual(await api.join(c.cam, crypto.randomUUID()))
    expect(refused.status).toBe(404)
  })

  it.each(EITHER_WAY)("a link is one nobody has when %s, whoever shared it", async (_, file) => {
    const c = await crewWithFriends("rx-lnk")
    const ana = await person("rx-lnk-a")
    const token = (await api.makeLink(c.owner, c.crewId)).body.data.token as string
    expect((await api.openLink(ana, token)).status).toBe(200)
    await file(ana, c.mate)

    const preview = (as: Person, t: string) => call(routes.linkPreview.GET, `/api/mobile/crews/links/${t}/preview`, as, { params: { token: t } })
    for (const door of [api.openLink, preview, (as: Person, t: string) => api.joinLink(as, t)]) {
      const refused = await door(ana, token)
      expect(refused).toEqual(await door(ana, UNKNOWN_LINK))
      expect(refused.status).toBe(404)
    }
    expect(await db.crew_members.count({ where: { crew_id: c.crewId, user_id: ana.id } })).toBe(0)
  })

  it("two who are friends stay so: the invite is made and accepted, whoever reported whom", async () => {
    const c = await crewWithFriends("rx-fr")
    await befriend(c.mate, c.cam)
    await report(c.mate, c.cam)
    await report(c.cam, c.owner)

    await api.invite(c.owner, c.crewId, [c.cam.id])
    expect(await invitesOf(c.cam)).toEqual([c.crewId])
    expect((await api.join(c.cam, c.crewId)).status).toBe(200)
  })

  it("two who are in it already stay in it: its page, the list and its chat are as they were", async () => {
    const [owner, mate, other] = [await person("rx-in-o"), await person("rx-in-m"), await person("rx-in-x")]
    const { crewId, roomId } = await crewOf(owner, [mate, other], "Saturday Lot")
    const pages = () => Promise.all([api.detail(other, crewId), call(routes.crews.GET, "/api/mobile/crews", other)])
    const before = await pages()
    expect(before.map((page) => page.status)).toEqual([200, 200])
    await report(mate, other)

    expect(await pages()).toEqual(before)
    for (const p of [mate, other]) expect((await api.send(p, roomId)).status).toBe(201)
  })
})
