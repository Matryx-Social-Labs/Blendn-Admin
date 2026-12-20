import { NextRequest } from "next/server"

/*
 * A concert-sized Lobby (SCRUM-1026, "Large events"): 2,000 posts, paged 100
 * at a time, every post exactly once, newest first, with the filter counts and
 * the type filter answered by the server. Real rows.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
import { signAccessToken } from "@/lib/mobile-auth"
import { cleanup, closeDb, db, makeEvent, makeUser, onboard, testId } from "./helpers"
import { sqlCounter } from "./sql-count"
/* eslint-disable @typescript-eslint/no-require-imports */
const board = require("@/app/api/mobile/events/[eventId]/board/route") as typeof import("@/app/api/mobile/events/[eventId]/board/route")
const preview = require("@/app/api/mobile/events/[eventId]/board/preview/route") as typeof import("@/app/api/mobile/events/[eventId]/board/preview/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const POSTS = 2_000
const AUTHORS = 40
const users: string[] = []
const events: string[] = []
let eventId = ""
let token = ""

afterAll(async () => {
  await db.board_posts.deleteMany({ where: { event_id: { in: events } } })
  await db.event_favorites.deleteMany({ where: { event_id: { in: events } } })
  await cleanup(users, events)
  await closeDb()
})

beforeAll(async () => {
  const host = await makeUser(testId("scale-host"), "organizer")
  users.push(host)
  eventId = await makeEvent(host)
  events.push(eventId)
  const start = new Date(Date.now() + 24 * 3_600_000)
  await db.events.update({ where: { id: eventId }, data: { start_time: start, end_time: new Date(start.getTime() + 3 * 3_600_000) } })
  const authors: string[] = []
  for (let i = 0; i < AUTHORS; i++) authors.push(await makeUser(testId(`scale-a${i}`)))
  users.push(...authors)
  const reader = await makeUser(testId("scale-reader"))
  users.push(reader)
  await onboard(reader)
  await db.event_favorites.create({ data: { event_id: eventId, user_id: reader } })
  token = signAccessToken(reader, `${reader}@itest.invalid`)

  // Every third an offer of a ride; the rest split between searches and chat. Some share a created_at, as a burst does.
  const base = Date.now() - POSTS * 1_000
  await db.board_posts.createMany({
    data: Array.from({ length: POSTS }, (_, i) => {
      const kind = i % 3 === 0 ? "offer" : i % 3 === 1 ? "seeking" : "chat"
      return {
        event_id: eventId,
        author_id: authors[i % AUTHORS],
        kind,
        ...(kind === "offer" && { sub_kind: "ride" as const, spaces_left: 2 }),
        body: `Post ${i}`,
        created_at: new Date(base + Math.floor(i / 2) * 1_000),
      }
    }),
  })
})

const get = async (query: string) => {
  const res = await board.GET(new NextRequest(`http://localhost/x${query}`, { headers: { authorization: `Bearer ${token}` } }), { params: Promise.resolve({ eventId }) })
  expect(res.status).toBe(200)
  return (await res.json()).data
}

describe("2,000 posts", () => {
  it("pages through every post exactly once, newest first, with no query per post", async () => {
    type Page = { posts: { id: string; createdAt: string }[]; pagination: { nextCursor: string | null; totalCount: number } }
    const page = (limit: number, cursor: string | null) => get(`?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`) as Promise<Page>
    const sql = sqlCounter()
    // What a cold read issues and a warm one does not is the instance's caches (the city catalogue, the account
    // blocklist), refreshed every 30-60 s: on a slow runner a refresh can land in any page. Not a cost of the page.
    const cold = (await sql.during(() => page(1, null))).sql
    const warm = new Set((await sql.during(() => page(1, null))).sql)
    const cached = new Set(cold.filter((q) => !warm.has(q)))
    const count = (issued: string[]) => issued.filter((q) => !cached.has(q)).length
    const seen: Page["posts"] = []
    const statements: number[] = []
    const cursors: (string | null)[] = [null]
    try {
      do {
        const { result, sql: issued } = await sql.during(() => page(100, cursors.at(-1)!))
        statements.push(count(issued))
        expect(result.pagination.totalCount).toBe(POSTS)
        seen.push(...result.posts)
        cursors.push(result.pagination.nextCursor)
      } while (cursors.at(-1) && statements.length < 50)
      // A per-post query grows with the page; a 1-post page at the same cursor is the baseline. Statements, not
      // milliseconds: a 2,000 ms ceiling here measured the runner (SCRUM-1598) and a per-post query fits under it.
      // Only as varied as the seed: no post has a photo, so a query per photo would not show.
      const one = async (cursor: string | null) => {
        const { result, sql: issued } = await sql.during(() => page(1, cursor))
        expect(result.posts).toHaveLength(1)
        return count(issued)
      }
      expect(statements[0]).toBe(await one(null))
      expect(new Set(statements.slice(1))).toEqual(new Set([await one(cursors[1])]))
    } finally {
      await sql.stop()
    }

    expect(statements).toHaveLength(POSTS / 100)
    expect(new Set(seen.map((p) => p.id)).size).toBe(POSTS)
    const times = seen.map((p) => Date.parse(p.createdAt))
    expect(times.every((t, i) => i === 0 || t <= times[i - 1])).toBe(true)
  })

  it("counts every chip from the server on the first page", async () => {
    const first = await get("?limit=20")
    expect(first.posts).toHaveLength(20)
    expect(first.counts).toEqual({ all: 2_000, offer: 667, seeking: 667, chat: 666, offerRides: 667, mine: 0, replies: 0 })
  })

  it("filters by type on the server, with the filtered total", async () => {
    const offers = await get("?kind=offer&limit=100")
    expect(offers.pagination.totalCount).toBe(667)
    expect(offers.posts.every((p: { kind: string }) => p.kind === "offer")).toBe(true)
  })

  it("previews two posts and the counts in one call", async () => {
    const res = await preview.GET(new NextRequest(`http://localhost/x`, { headers: { authorization: `Bearer ${token}` } }), { params: Promise.resolve({ eventId }) })
    const data = (await res.json()).data
    expect(data.latest).toHaveLength(2)
    expect(data.counts).toMatchObject({ all: 2_000, offerRides: 667 })
  })
})
