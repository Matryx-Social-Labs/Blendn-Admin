import { readFileSync, readdirSync, statSync } from "fs"
import { join } from "path"

/**
 * Friends never meet as strangers in a room (the owner's rule, 2026-10-22,
 * plans/friends-in-room.md). Every surface that lists, ranks, pairs or counts
 * strangers asks `lib/room-people.ts` (`notStrangersTo`, `knownToEachOther`,
 * `strangersApartBetween`). A new people surface that forgets is the bug this
 * stops; the failure names the file.
 *
 * The control: a source that does NOT reference the helper is rejected, so the
 * scan cannot pass vacuously (recorded in negative-controls.json).
 */
const ROOT = join(__dirname, "..")
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8")
// `hiddenInRooms` and `viewersHiddenFromMany` carry `notStrangersTo` inside them.
const REFERENCES = /\b(notStrangersTo|knownToEachOther|strangersApartBetween|hiddenInRooms|viewersHiddenFromMany)\b/

export const PEOPLE_SURFACES = [
  "lib/matches.ts",
  "app/api/mobile/events/[eventId]/checkins/route.ts",
  "lib/room-preview.ts",
  "app/api/mobile/chat/groups/[chatGroupId]/participants/route.ts",
  "lib/socket-server.ts",
  "app/api/mobile/events/[eventId]/matches/likes/route.ts",
  "app/api/mobile/events/[eventId]/waves/route.ts",
  "app/api/mobile/message-requests/route.ts",
  // B3
  "lib/crews/presence.ts",
  "lib/crews/like.ts",
  // The Lobby's match push (`strangersApartBetween`); its reads ask `hiddenInRooms` (ROOM_LISTS below).
  "lib/lobby.ts",
  "app/api/mobile/events/[eventId]/board/[postId]/requests/route.ts",
  "lib/board-access.ts",
  "lib/trust.ts",
  // The night's people (SV6, #728).
  "lib/night-people.ts",
]

describe("every people surface in a room asks lib/room-people.ts", () => {
  it("rejects a source that does not reference it (the control)", () => {
    expect(REFERENCES.test("const hidden = await blockCounterparties(me)")).toBe(false)
    expect(REFERENCES.test("const hidden = [...(await notStrangersTo(me))]")).toBe(true)
  })

  it("lists each surface it was written for, all of which still exist", () => {
    for (const file of PEOPLE_SURFACES) expect(read(file).length).toBeGreaterThan(0)
  })

  it("has every listed surface reference the helper", () => {
    const missing = PEOPLE_SURFACES.filter((file) => !REFERENCES.test(read(file)))
    expect(missing).toEqual([])
  })
})

/**
 * The other half, as a SCAN so a surface nobody listed is caught too: reading a
 * person's friends with `friendIdsOf` (the friendships alone) from anywhere but the
 * friend code and the crews (whose membership REQUIRES a friendship) misses the
 * 24 h of an ended friendship that `notStrangersTo` carries. A people surface calls
 * `notStrangersTo`; a deliberate friends-only read says `// friends-only: why`.
 */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sources(path)
    return /\.tsx?$/.test(name) ? [path] : []
  })
}

describe("no people surface reads friends without the 24 h of an ended friendship", () => {
  const ALLOWED = /^(lib\/friends\.ts|lib\/room-people\.ts|lib\/crews\/|app\/api\/mobile\/friends\/)/
  const offenders = () =>
    [...sources(join(ROOT, "app")), ...sources(join(ROOT, "lib"))]
      .map((f) => ({ file: f.slice(ROOT.length + 1), src: readFileSync(f, "utf8") }))
      .filter(({ file, src }) => !ALLOWED.test(file) && /\bfriendIdsOf\(/.test(src) && !/\/\/ friends-only:/.test(src))
      .map((r) => r.file)

  it("finds the crews' reads, so the scan matches something", () => {
    const crew = readFileSync(join(ROOT, "lib/crews/crews.ts"), "utf8")
    expect(/\bfriendIdsOf\(/.test(crew)).toBe(true)
  })

  it("lists no file outside the friend code and the crews that calls friendIdsOf", () => {
    expect(offenders()).toEqual([])
  })
})

/**
 * Who a viewer never sees in a room is ONE list (SCRUM-1386): blocks either way,
 * closed pairs, friends and the people they reported, `hiddenInRooms` (and its
 * reverse for a pushed arrival or departure, `viewersHiddenFromMany`). A room
 * list that hides fewer people than the deck lets the viewer diff the two and
 * single out the handle of somebody they unmatched or reported. Each of these
 * lists people in a room to a viewer; each must ask the one helper.
 */
const ROOM_LISTS = [
  "lib/matches.ts",
  "lib/waves.ts",
  "lib/night-people.ts",
  "lib/room-preview.ts",
  "app/api/mobile/events/[eventId]/checkins/route.ts",
  "app/api/mobile/chat/groups/[chatGroupId]/participants/route.ts",
  "lib/socket-server.ts",
  // The Lobby (SCRUM-1476): the list, one post, the event page's preview, the room card, the news count, an ask.
  "app/api/mobile/events/[eventId]/board/route.ts",
  "app/api/mobile/events/[eventId]/board/[postId]/route.ts",
  "app/api/mobile/events/[eventId]/board/preview/route.ts",
  "app/api/mobile/events/[eventId]/board/summary/route.ts",
  "lib/lobby-news.ts",
  "app/api/mobile/events/[eventId]/board/[postId]/requests/route.ts",
]
const ASKS_THE_LIST = /\b(hiddenInRooms|viewersHiddenFromMany)\(/

describe("every room people list hides who the deck hides, through one helper", () => {
  it("rejects a source that builds its own list (the control)", () => {
    expect(ASKS_THE_LIST.test("const hidden = [...(await blockCounterparties(me)), ...(await notStrangersTo(me))]")).toBe(false)
    expect(ASKS_THE_LIST.test("const hidden = await hiddenInRooms(me)")).toBe(true)
  })

  it("has every room list call it", () => {
    expect(ROOM_LISTS.filter((file) => !ASKS_THE_LIST.test(read(file)))).toEqual([])
  })

  // Two forms of one read: `hiddenInRooms`'s (room-people) and the chat lists' one statement (conversations).
  it("leaves no other copy of the reported-people read than lib/room-people.ts and lib/conversations.ts", () => {
    const copies = [...sources(join(ROOT, "app")), ...sources(join(ROOT, "lib"))]
      .map((f) => ({ file: f.slice(ROOT.length + 1), src: readFileSync(f, "utf8") }))
      .filter(({ file, src }) => !["lib/room-people.ts", "lib/conversations.ts"].includes(file) && !file.startsWith("app/dashboard/") && /user_reports\.findMany\(\{\s*where:\s*\{\s*reporter_id|FROM user_reports WHERE reporter_id/.test(src))
      .map((r) => r.file)
    expect(copies).toEqual([])
  })
})

/**
 * A room's chat (SCRUM-1476): its lines, history, typing, departures, the rooms
 * list and the Lobby's asks hide what the deck hides but friends, through
 * `keptApartIn` (what a viewer reads) or `keptApartFrom` (who must not receive
 * what one person sends: a report is one direction). A chat reader on
 * `blockCounterparties` alone shows a closed pair's or a reported person's
 * handle typing in a room whose roster hides them.
 */
const CHAT_LISTS = [
  "app/api/mobile/chat/groups/[chatGroupId]/messages/route.ts",
  "app/api/mobile/events/[eventId]/chat/route.ts",
  "lib/room-delivery.ts",
  "lib/socket-server.ts",
  "app/api/mobile/chat/groups/[chatGroupId]/leave/route.ts",
  "app/api/mobile/chat/groups/route.ts",
  "lib/muted-rooms.ts",
  "app/api/mobile/board/requests/route.ts",
  "app/api/mobile/board/requests/[requestId]/route.ts",
  "app/api/mobile/events/[eventId]/board/summary/route.ts",
  "lib/board-access.ts",
  "lib/lobby.ts",
]
const ASKS_THE_CHAT_LIST = /\b(keptApartIn|keptApartFrom)\(/

describe("every room chat reader hides who the deck hides, friends aside", () => {
  it("rejects a reader on the block list alone (the control)", () => {
    expect(ASKS_THE_CHAT_LIST.test("const blockedIds = await blockCounterparties(me)")).toBe(false)
    expect(ASKS_THE_CHAT_LIST.test("const blocked = keptApartFrom(me)")).toBe(true)
  })

  it("has every chat reader call it", () => {
    expect(CHAT_LISTS.filter((file) => !ASKS_THE_CHAT_LIST.test(read(file)))).toEqual([])
  })
})
