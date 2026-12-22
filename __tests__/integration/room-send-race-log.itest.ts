import { NextRequest } from "next/server"
import type { PrismaClient } from "@prisma/client"
import { db as appDb } from "@/lib/db"

/*
 * One log line per room send that reached the moderation race (SCRUM-1525, D-062).
 *
 * At the pilot every room line took ~1,020 ms of server time: the inline OpenAI
 * check lost the fixed 1 s race every time, and nothing recorded how long it
 * took or how it ended. This pins the measurement on both send routes and that
 * it changes nothing else: one `logger.info("Room send moderation race", …)`
 * with `inlineMs` (from the check's start to the race's end), `outcome` and
 * `route`, plus `lateMs`/`lateOutcome` only for a big room's awaited late
 * verdict; no ids, no content. A send the synchronous checks refuse or hide
 * never reaches the race and logs nothing.
 *
 * `setTimeout` and `performance` are faked (and nothing else, so Postgres and
 * the route's I/O run for real): the race's 1 s timer and the vendor's delay
 * move only when a test advances them, and `inlineMs` is read off that clock.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

const mockCheckText = jest.fn()
jest.mock("@/lib/moderation/openai-moderation", () => ({
  ...jest.requireActual("@/lib/moderation/openai-moderation"),
  checkTextContent: (...a: unknown[]) => mockCheckText(...a),
}))
const mockHere = jest.fn()
jest.mock("@/lib/attendee-counts", () => ({
  ...jest.requireActual("@/lib/attendee-counts"),
  // Everybody here now; the big-room rule reads hereCount + earlierCount (D-065).
  hereNowFor: async (...a: unknown[]) => {
    const hereCount = await mockHere(...a)
    return { hereCount, hereConfirmed: hereCount, earlierCount: 0 }
  },
}))
const emitted: string[] = []
jest.mock("@/lib/socket-server", () => ({
  ...jest.requireActual("@/lib/socket-server"),
  emitChatMessage: (...a: unknown[]) => void emitted.push((a[1] as { content: string }).content),
}))

import { signAccessToken } from "@/lib/mobile-auth"
import { logger } from "@/lib/logger"
import { recordTextSuccess } from "@/lib/moderation/text-breaker"
import type { ModerationCheck } from "@/lib/moderation/openai-moderation"
import { attended, db, closeDb, makeUser, testId } from "./helpers"

/* eslint-disable @typescript-eslint/no-require-imports */
const groupRoute = require("@/app/api/mobile/chat/groups/[chatGroupId]/messages/route") as typeof import("@/app/api/mobile/chat/groups/[chatGroupId]/messages/route")
const eventRoute = require("@/app/api/mobile/events/[eventId]/chat/route") as typeof import("@/app/api/mobile/events/[eventId]/chat/route")
const realModeration = jest.requireActual("@/lib/moderation/openai-moderation") as typeof import("@/lib/moderation/openai-moderation")
/* eslint-enable @typescript-eslint/no-require-imports */

const LINE = "Room send moderation race"
const HOUR = 60 * 60 * 1000
const BIG = 500
const SMALL = 8
const users: string[] = []
const events: string[] = []
const realSetTimeout = global.setTimeout

/*
 * A send leaves writes running after its response: the `clean` status, a review flag, the hide and
 * auto-mute queries, and the product-events flush whose timer `runOnlyPendingTimers` fires. A measured
 * run had each finished within ~20 ms of the test's end.
 * A test ends when they have, so none of them runs into the next test or the clean-up. Counted on the
 * app's own client (`lib/db`, its pool and timeouts), the one the routes use; closeDb closes it.
 */
let inFlight = 0
let opsSeen = 0
beforeAll(() => {
  globalThis.prisma = appDb.$extends({
    query: {
      async $allOperations({ args, query }) {
        inFlight++
        opsSeen++
        try {
          return await query(args)
        } finally {
          inFlight--
        }
      },
    },
  }) as unknown as PrismaClient
})
// shortcut: "settled" is no operation in flight for QUIET_POLLS polls in a row; a chain with a longer gap than that between two writes would be cut short. Upgrade to awaiting the route's own promises if one appears.
const QUIET_POLLS = 5
async function writesSettled() {
  for (let quiet = 0, polls = 0; quiet < QUIET_POLLS; polls++) {
    if (polls > 5000) throw new Error("the send's writes never settled")
    await new Promise((r) => realSetTimeout(r, 1))
    quiet = inFlight === 0 ? quiet + 1 : 0
  }
}

afterAll(async () => {
  if (events.length) {
    const groups = await db.chat_groups.findMany({ where: { event_id: { in: events } }, select: { id: true } })
    const ids = groups.map((g) => g.id)
    await db.moderation_flags.deleteMany({ where: { chat_group_id: { in: ids } } })
    await db.chat_messages.deleteMany({ where: { chat_group_id: { in: ids } } })
    await db.chat_group_members.deleteMany({ where: { chat_group_id: { in: ids } } })
    await db.chat_groups.deleteMany({ where: { id: { in: ids } } })
    await db.event_occurrences.deleteMany({ where: { event_id: { in: events } } })
    await db.events.deleteMany({ where: { id: { in: events } } })
  }
  if (users.length) await db.user.deleteMany({ where: { id: { in: users } } })
  await closeDb()
})

async function liveRoom() {
  const owner = await makeUser(testId("rl_own"), "organizer")
  users.push(owner)
  const now = Date.now()
  const event = await db.events.create({
    data: {
      slug: testId("rl"),
      title: `Room ${testId("t")}`,
      description: "integration fixture",
      start_time: new Date(now - HOUR),
      end_time: new Date(now + 3 * HOUR),
      timezone: "UTC",
      status: "published",
      organizer_id: owner,
    },
  })
  events.push(event.id)
  await db.event_occurrences.create({
    data: { event_id: event.id, occurs_on: new Date(event.start_time.toISOString().slice(0, 10)), start_time: event.start_time, end_time: event.end_time },
  })
  const group = await db.chat_groups.create({ data: { event_id: event.id, name: "room", status: "active" } })
  const memberId = await makeUser(testId("rl_m"))
  users.push(memberId)
  const { email } = await db.user.findUniqueOrThrow({ where: { id: memberId }, select: { email: true } })
  await db.chat_group_members.create({ data: { chat_group_id: group.id, user_id: memberId, anonymous_name: `Pseudo ${testId("x")}` } })
  // Somebody who was there (D-064): an event's room admits a check-in, not a member row.
  await attended(event.id, memberId)
  return { eventId: event.id, groupId: group.id, token: signAccessToken(memberId, email) }
}
type Room = Awaited<ReturnType<typeof liveRoom>>

const post = (url: string, token: string, body: object) =>
  new NextRequest(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) })

const ROUTES = {
  group: (r: Room, content: string) =>
    groupRoute.POST(post(`http://localhost/api/mobile/chat/groups/${r.groupId}/messages`, r.token, { content, type: "text" }), {
      params: Promise.resolve({ chatGroupId: r.groupId }),
    }),
  event: (r: Room, content: string) =>
    eventRoute.POST(post(`http://localhost/api/mobile/events/${r.eventId}/chat`, r.token, { content, type: "text" }), {
      params: Promise.resolve({ eventId: r.eventId }),
    }),
} as const

let setTimeoutSpy: jest.SpyInstance
let infoSpy: jest.SpyInstance
const raceLines = () => infoSpy.mock.calls.filter((c) => c[0] === LINE).map((c) => c[1] as Record<string, unknown>)

/** Real time passes (the database answers); fake time stands still until `until` holds, then moves `ms`. */
async function advanceWhen(until: () => boolean, ms: number) {
  for (let waited = 0; !until(); waited++) {
    if (waited > 5000) throw new Error("the route never reached the point the test waits for")
    await new Promise((r) => realSetTimeout(r, 1))
  }
  await jest.advanceTimersByTimeAsync(ms)
}
/** The race's own 1 s timer is armed: the row is written and the route is waiting on the check. */
const raceArmed = () => setTimeoutSpy.mock.calls.some((c) => c[1] === 1000)
const after = (ms: number, check: ModerationCheck) => () => new Promise<ModerationCheck>((r) => setTimeout(() => r(check), ms))
const CLEAN: ModerationCheck = { checked: true, result: null }

beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: ["Date", "hrtime", "nextTick", "queueMicrotask", "setImmediate", "clearImmediate", "setInterval", "clearInterval"],
  })
  setTimeoutSpy = jest.spyOn(global, "setTimeout")
  infoSpy = jest.spyOn(logger, "info")
  mockCheckText.mockReset()
  mockHere.mockReset().mockResolvedValue(SMALL)
  emitted.length = 0
  recordTextSuccess()
  process.env.OPENAI_API_KEY = "sk-itest"
})
afterEach(async () => {
  // Fire what the send left waiting (a slow vendor's answer, for the pipeline), then let it finish on real time.
  jest.runOnlyPendingTimers()
  // The spies first: restored after the clock, the setTimeout spy would put the fake one back.
  jest.restoreAllMocks()
  jest.useRealTimers()
  await writesSettled()
  // The counter sees the routes' own client: were it to stop, the drain above would be a 5 ms sleep.
  expect(opsSeen).toBeGreaterThan(0)
  opsSeen = 0
})

describe.each(["group", "event"] as const)("the %s route", (route) => {
  const send = ROUTES[route]

  it("logs a 50 ms verdict as `verdict`, inside the second", async () => {
    const r = await liveRoom()
    mockCheckText.mockImplementation(after(50, CLEAN))
    const res = send(r, `quick ${route}`)
    await advanceWhen(raceArmed, 50)
    expect((await res).status).toBe(201)
    expect(raceLines()).toEqual([{ inlineMs: 50, outcome: "verdict", route }])
  })

  it("counts from the check's start, beside the write, not from the race", async () => {
    const r = await liveRoom()
    mockCheckText.mockImplementation(after(50, CLEAN))
    const res = send(r, `overlapped ${route}`)
    // 30 ms pass while the row is being written (the check has started, the race is not armed yet)…
    let armedEarly = true
    await advanceWhen(() => {
      if (mockCheckText.mock.calls.length === 0) return false
      armedEarly = raceArmed()
      return true
    }, 30)
    expect(armedEarly).toBe(false)
    // …and 20 more once the race waits: the verdict lands at 50, all of it counted.
    await advanceWhen(raceArmed, 20)
    expect((await res).status).toBe(201)
    expect(raceLines()).toEqual([{ inlineMs: 50, outcome: "verdict", route }])
  })

  it("logs a 1,500 ms verdict in a small room once it lands: `timeout` at 1 s, then lateMs 500, after the response and the emit", async () => {
    const r = await liveRoom()
    mockCheckText.mockImplementation(after(1500, CLEAN))
    const res = send(r, `slow ${route}`)
    await advanceWhen(raceArmed, 1000)
    expect((await res).status).toBe(201)
    // Answered and emitted, and the line not written yet: it waits for the check, the send does not.
    expect(emitted).toContain(`slow ${route}`)
    expect(raceLines()).toEqual([])
    await jest.advanceTimersByTimeAsync(500)
    expect(raceLines()).toEqual([{ inlineMs: 1000, outcome: "timeout", route, lateMs: 500, lateOutcome: "verdict" }])
  })

  it("says `error` late for a check that rejects after a lost race, still one line", async () => {
    const r = await liveRoom()
    mockCheckText.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(new Error("vendor exploded late")), 1500)))
    const res = send(r, `late broken ${route}`)
    await advanceWhen(raceArmed, 1000)
    expect((await res).status).toBe(201)
    expect(raceLines()).toEqual([])
    await jest.advanceTimersByTimeAsync(500)
    expect(raceLines()).toEqual([{ inlineMs: 1000, outcome: "timeout", route, lateMs: 500, lateOutcome: "error" }])
  })

  it("logs a check that rejects as `error`", async () => {
    const r = await liveRoom()
    mockCheckText.mockRejectedValue(new Error("vendor exploded"))
    expect((await send(r, `broken ${route}`)).status).toBe(201)
    expect(raceLines()).toEqual([{ inlineMs: 0, outcome: "error", route }])
  })

  it("logs the vendor's own error answer (a 5xx, the breaker open) as `error`", async () => {
    const r = await liveRoom()
    mockCheckText.mockResolvedValue({ checked: false, reason: "error" })
    expect((await send(r, `down ${route}`)).status).toBe(201)
    expect(raceLines()).toEqual([{ inlineMs: 0, outcome: "error", route }])
  })

  it("logs no key as `no_key`, through the real check", async () => {
    const r = await liveRoom()
    delete process.env.OPENAI_API_KEY
    mockCheckText.mockImplementation((content: string) => realModeration.checkTextContent(content))
    expect((await send(r, `keyless ${route}`)).status).toBe(201)
    expect(raceLines()).toEqual([{ inlineMs: 0, outcome: "no_key", route }])
  })

  it("adds the big room's awaited late verdict at once, before the response", async () => {
    const r = await liveRoom()
    mockHere.mockResolvedValue(BIG)
    mockCheckText.mockImplementation(after(1500, CLEAN))
    const res = send(r, `big ${route}`)
    await advanceWhen(raceArmed, 1000)
    await advanceWhen(() => mockHere.mock.calls.length > 0, 500)
    expect((await res).status).toBe(201)
    expect(raceLines()).toEqual([{ inlineMs: 1000, outcome: "timeout", route, lateMs: 500, lateOutcome: "verdict" }])
  })

  it("logs a big room's refusal too: no late verdict, a 503, and the late outcome said", async () => {
    const r = await liveRoom()
    mockHere.mockResolvedValue(BIG)
    mockCheckText.mockImplementation(after(1500, { checked: false, reason: "error" }))
    const res = send(r, `refused ${route}`)
    await advanceWhen(raceArmed, 1000)
    await advanceWhen(() => mockHere.mock.calls.length > 0, 500)
    expect((await res).status).toBe(503)
    expect(raceLines()).toEqual([{ inlineMs: 1000, outcome: "timeout", route, lateMs: 500, lateOutcome: "error" }])
    expect(emitted).toEqual([])
  })

  it("logs one `verdict` line for a line the model hides inside the second, and emits nothing", async () => {
    const r = await liveRoom()
    mockCheckText.mockResolvedValue({ checked: true, result: { action: "hide", source: "openai_text", categories: { hate: 0.99 }, confidence: 0.99 } })
    const res = await send(r, `hidden quietly ${route}`)
    expect(res.status).toBe(200)
    expect(raceLines()).toEqual([{ inlineMs: 0, outcome: "verdict", route }])
    expect(emitted).toEqual([])
  })

  it("carries exactly the allowed keys: no user, message, room or event id, no content, no categories", async () => {
    const r = await liveRoom()
    mockCheckText.mockResolvedValue({ checked: true, result: { action: "flag", source: "openai_text", categories: { harassment: 0.6 }, confidence: 0.6 } })
    expect((await send(r, `flagged words ${route}`)).status).toBe(201)
    const [line, ...rest] = raceLines()
    expect(rest).toEqual([])
    expect(Object.keys(line).sort()).toEqual(["inlineMs", "outcome", "route"])
    expect(Number.isInteger(line.inlineMs)).toBe(true)
  })

  it("carries exactly the allowed keys for a late line in a small room", async () => {
    const r = await liveRoom()
    mockCheckText.mockImplementation(after(1500, CLEAN))
    const res = send(r, `slow keys ${route}`)
    await advanceWhen(raceArmed, 1000)
    expect((await res).status).toBe(201)
    await jest.advanceTimersByTimeAsync(500)
    const [line, ...rest] = raceLines()
    expect(rest).toEqual([])
    expect(Object.keys(line).sort()).toEqual(["inlineMs", "lateMs", "lateOutcome", "outcome", "route"])
    expect(Number.isInteger(line.lateMs)).toBe(true)
  })

  it("answers the same when the logger throws", async () => {
    const r = await liveRoom()
    mockCheckText.mockResolvedValue(CLEAN)
    const shape = async (res: Response) =>
      JSON.stringify(await res.json())
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
        .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<at>")
        .replace(/line [ab]/g, "<content>")
    const fine = await send(r, `line a ${route}`)
    infoSpy.mockImplementation((message: string) => {
      if (message === LINE) throw new Error("log transport down")
    })
    const failing = await send(r, `line b ${route}`)
    expect(failing.status).toBe(fine.status)
    expect(await shape(failing)).toBe(await shape(fine))
    expect(emitted).toEqual([`line a ${route}`, `line b ${route}`])
  })

  it("still hides what the model hides, emitting nothing, when the logger throws", async () => {
    // A throw out of the log would land in the route's catch, skip the hide and emit the line.
    const r = await liveRoom()
    mockCheckText.mockResolvedValue({ checked: true, result: { action: "hide", source: "openai_text", categories: { hate: 0.99 }, confidence: 0.99 } })
    infoSpy.mockImplementation((message: string) => {
      if (message === LINE) throw new Error("log transport down")
    })
    const res = await send(r, `hidden ${route}`)
    expect(res.status).toBe(200)
    expect(JSON.stringify(await res.json())).toContain('"moderation_hidden":true')
    expect(emitted).toEqual([])
  })

  it("logs nothing for a line the synchronous checks hide before the race", async () => {
    const r = await liveRoom()
    mockCheckText.mockResolvedValue(CLEAN)
    const res = await send(r, "call me on 9876543210")
    expect(res.status).toBe(200)
    expect(mockCheckText).not.toHaveBeenCalled()
    expect(raceLines()).toEqual([])
  })
})
