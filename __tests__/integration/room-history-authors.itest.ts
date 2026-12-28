/*
 * What a room calls the people who wrote in it, read by somebody still there.
 *
 * A crew's room says "Someone", without a photo, for an account that was
 * deleted and for one locked as known to be under 18: on their line, on a quote
 * of it, in the answer to a send that quotes it, and as the last line in the
 * list of chats. The mark on the account alone decides, so the name is back when
 * a lock is lifted. A suspended account keeps its first name and photo.
 *
 * Every other room keeps the pseudonym each author had there. A direct thread
 * with a deleted or a locked account does not open (locked-account-lists.itest.ts).
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
// What is under test is what an erasure leaves to read; who may delete is deletion-reauth.itest.ts.
jest.mock("@/lib/deletion-reauth", () => ({ deletionReauthRefusal: async () => null }))

import { SYSTEM_USER_ID } from "@/lib/event-kind"
import { resetMemoryStore } from "@/lib/rate-limit-store"

import { api, arrive, call, cleanupCrewWorld, crewOf, liveEvent, person, world, type Person } from "./crew-world"
import { db, makeUser, testId } from "./helpers"

// eslint-disable-next-line @typescript-eslint/no-require-imports
const eventChatRoute = require("@/app/api/mobile/events/[eventId]/chat/route") as typeof import("@/app/api/mobile/events/[eventId]/chat/route")

afterAll(async () => {
  await db.audit_logs.deleteMany({ where: { OR: [{ resource_id: { in: world.users } }, { user_id: { in: world.users } }] } })
  await cleanupCrewWorld()
})

const markLocked = (p: Person, at: Date | null) => db.profiles.update({ where: { id: p.id }, data: { under_18_since: at } })
const markDeleted = (p: Person, at: Date | null) => db.user.update({ where: { id: p.id }, data: { deletedAt: at } })
const suspend = (p: Person) => db.user.update({ where: { id: p.id }, data: { suspended_at: new Date() } })
const erase = async (p: Person) => expect((await api.erase(p)).status).toBe(200)

/** One line in a room, as the author's row; its id. */
const speak = async (roomId: string, p: Pick<Person, "id">) =>
  (await db.chat_messages.create({ data: { chat_group_id: roomId, user_id: p.id, content: testId("line") }, select: { id: true } })).id

interface Line {
  id: string
  user: { name: string; image: string | null }
  parent_message?: { id: string; user: { name: string } } | null
}

/** A crew's room, its owner reading, where each of the others has a photo and said one line. */
async function crewRoom(label: string, ...firstNames: string[]) {
  const viewer = await person(`${label}-v`)
  const people = await Promise.all(firstNames.map((first) => person(`${label}-${first}`, `${first} ${label} Rao`)))
  const { roomId } = await crewOf(viewer, people)
  const authors = await Promise.all(
    people.map(async (p, i) => {
      const photo = `https://cdn.itest.invalid/${p.id}.jpg`
      await db.user.update({ where: { id: p.id }, data: { image: photo } })
      return { ...p, first: firstNames[i], photo, line: await speak(roomId, p) }
    })
  )

  let minutes = 0
  /** What each surface of the room calls the author of this line, once the viewer has quoted it and it is the newest. */
  const reads = async (line: string) => {
    // One quote for each read is more than a person sends in ten seconds.
    resetMemoryStore()
    const answer = await api.reply(viewer, roomId, line, `hi ${testId("m")}`)
    expect(answer.status).toBe(201)
    await db.chat_messages.update({ where: { id: line }, data: { created_at: new Date(Date.now() + ++minutes * 60_000) } })
    const { messages } = (await api.read(viewer, roomId)).body.data as { messages: Line[] }
    const { lastMessage } = (await api.chatGroups(viewer)).body.data.rooms.find((r: { id: string }) => r.id === roomId)
    expect(lastMessage.id).toBe(line)
    const said = messages.find((m) => m.id === line)
    return {
      author: said?.user.name,
      photo: said?.user.image,
      quoted: messages.find((m) => m.parent_message?.id === line)?.parent_message?.user.name,
      answered: answer.body.data.parent_message.user.name,
      last: lastMessage.user.name,
    }
  }
  return { viewer, roomId, authors, reads }
}

const named = ({ first, photo }: { first: string; photo: string | null }) => ({ author: first, photo, quoted: first, answered: first, last: first })
const SOMEONE = { author: "Someone", photo: null, quoted: "Someone", answered: "Someone", last: "Someone" }

describe("a crew's room", () => {
  it("says Someone for a locked author as for a deleted one, and the first name of a suspended or an ordinary one", async () => {
    const { viewer, roomId, authors, reads } = await crewRoom("rha", "Tara", "Lakshmi", "Suman", "Devika")
    const [adult, locked, suspended, deleted] = authors
    // Blend’n's own line, as when another crew waves: that account has no profile row, and no row is no lock.
    const ours = await speak(roomId, { id: SYSTEM_USER_ID })
    await markLocked(locked, new Date())
    await suspend(suspended)
    await erase(deleted)

    expect({
      adult: await reads(adult.line),
      locked: await reads(locked.line),
      suspended: await reads(suspended.line),
      deleted: await reads(deleted.line),
      ours: await reads(ours),
    }).toEqual({ adult: named(adult), locked: SOMEONE, suspended: named(suspended), deleted: SOMEONE, ours: named({ first: "Blendn", photo: null }) })

    // And nothing else in the page says who they are.
    const page = JSON.stringify((await api.read(viewer, roomId)).body)
    expect(page).toContain(adult.first)
    for (const p of [locked, deleted]) {
      expect(page).not.toContain(p.first)
      expect(page).not.toContain(p.photo)
    }
  })

  it.each([
    ["locked", markLocked],
    ["deleted", markDeleted],
  ] as const)("goes by the %s mark alone: Someone while it stands, the name and the photo without it", async (state, mark) => {
    const { authors, reads } = await crewRoom(`rhm-${state}`, "Lakshmi")
    const [author] = authors
    expect(await reads(author.line)).toEqual(named(author))
    await mark(author, new Date())
    expect(await reads(author.line)).toEqual(SOMEONE)
    await mark(author, null)
    expect(await reads(author.line)).toEqual(named(author))
  })
})

describe("a room that goes by pseudonyms", () => {
  it("keeps the one each author had there: an event's room by both its doors, a Blend's and a Lobby post's", async () => {
    const [viewer, mate, other, locked, suspended, deleted] = await Promise.all(["v", "m", "o", "l", "s", "d"].map((l) => person(`rhp-${l}`)))
    const authors = { locked, suspended, deleted }
    // A photo each, so a line without one is the room's doing.
    await db.user.updateMany({ where: { id: { in: Object.values(authors).map((p) => p.id) } }, data: { image: "https://cdn.itest.invalid/face.jpg" } })
    const host = await makeUser("rhp-host", "organizer")
    world.users.push(host)
    const A = await crewOf(viewer, [mate], "Night Owls")
    const B = await crewOf(other, [locked, suspended, deleted], "Early Birds")
    const { eventId, occurrenceId } = await liveEvent(host)
    const tonight = new Map<string, string>()
    for (const p of [viewer, mate, other, locked, suspended, deleted]) tonight.set(p.id, await arrive(eventId, occurrenceId, p))
    const inTheCar = (p: Person) => `Crane ${p.id}`

    const eventRoom = await db.chat_groups.findUniqueOrThrow({ where: { event_id: eventId }, select: { id: true } })
    await api.waveCrew(viewer, eventId, B.crewId, A.crewId)
    const blendRoomId = (await api.waveCrew(other, eventId, A.crewId, B.crewId)).body.data.blend.chatGroupId as string
    const post = await db.board_posts.create({ data: { event_id: eventId, author_id: viewer.id, kind: "offer", body: testId("ride"), spaces_left: 3 } })
    const postRoom = await db.chat_groups.create({
      data: {
        kind: "board_post",
        board_post_id: post.id,
        name: "Car to the venue",
        members: { create: [viewer, locked, suspended, deleted].map((p) => ({ user_id: p.id, anonymous_name: inTheCar(p) })) },
      },
      select: { id: true },
    })

    const eventDoor = () => call(eventChatRoute.GET, `/api/mobile/events/${eventId}/chat`, viewer, { params: { eventId } })
    const door = (roomId: string) => () => api.read(viewer, roomId)
    const rooms = [
      { roomId: eventRoom.id, read: eventDoor, name: (p: Person) => tonight.get(p.id) },
      { roomId: eventRoom.id, read: door(eventRoom.id), name: (p: Person) => tonight.get(p.id) },
      { roomId: blendRoomId, read: door(blendRoomId), name: (p: Person) => tonight.get(p.id) },
      { roomId: postRoom.id, read: door(postRoom.id), name: inTheCar },
    ]
    const lines = new Map<string, string>()
    for (const roomId of new Set(rooms.map((r) => r.roomId))) {
      for (const p of Object.values(authors)) lines.set(`${roomId}|${p.id}`, await speak(roomId, p))
    }

    /** Each room's own read, and the name and photo on each author's line in it. */
    const heard = () =>
      Promise.all(
        rooms.map(async ({ roomId, read }) => {
          const { messages } = (await read()).body.data as { messages: Line[] }
          return Object.values(authors).map((p) => messages.find((m) => m.id === lines.get(`${roomId}|${p.id}`))?.user)
        })
      )
    const byPseudonym = rooms.map(({ name }) =>
      Object.values(authors).map((p) => expect.objectContaining({ name: name(p), image: null }))
    )
    expect(await heard()).toEqual(byPseudonym)

    await markLocked(locked, new Date())
    await suspend(suspended)
    await erase(deleted)
    expect(await heard()).toEqual(byPseudonym)
  })
})
