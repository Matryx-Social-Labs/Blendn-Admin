import { createServer, type Server } from "http"
import type { AddressInfo } from "net"
import { NextRequest } from "next/server"

process.env.MOBILE_JWT_SECRET = process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"
process.env.NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET ?? "itest-nextauth-secret-0123456789abcdefgh"
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { signAccessToken } from "@/lib/mobile-auth"
import { runStaffAlertSweep } from "@/lib/staff-alert"
import { cleanup, closeDb, db, makeEvent, makeUser, onboard } from "./helpers"

/*
 * Urgent report reasons page a phone (D-032), driven: reports filed through the
 * real mobile route as signed-in people, the real minute sweep over a
 * db:migrate database, and two real HTTP listeners standing in for the page
 * webhook and the staff webhook. What each listener got is logged as
 * `[readback]` lines for the CI log.
 */
/* eslint-disable @typescript-eslint/no-require-imports */
const userReport = require("@/app/api/mobile/users/[userId]/report/route") as typeof import("@/app/api/mobile/users/[userId]/report/route")
/* eslint-enable @typescript-eslint/no-require-imports */

type Handler = (req: NextRequest, ctx: { params: Promise<never> }) => Promise<Response>
type Person = { id: string; token: string }
type Listener = { server: Server; url: string; bodies: string[] }

/** The sweep's window trails now by its commit grace (10 s, lib/staff-alert.ts); a sweep this far ahead covers now. */
const PAST_GRACE_MS = 11_000
/** Words that must never leave the platform: a report's own description. */
const DESCRIPTION = "he said his name is Rahul and he is 16"

const users: string[] = []
const events: string[] = []
let page: Listener
let staff: Listener

async function listen(path: string): Promise<Listener> {
  const bodies: string[] = []
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => (body += chunk))
    req.on("end", () => {
      bodies.push(body)
      res.writeHead(200).end("ok")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, bodies }
}

beforeAll(async () => {
  page = await listen("/page-itest")
  staff = await listen("/staff-itest")
  process.env.STAFF_PAGE_WEBHOOK_URL = page.url
  process.env.STAFF_ALERT_SLACK_WEBHOOK_URL = staff.url
  delete process.env.STAFF_PAGE_EMAIL
  delete process.env.STAFF_ALERT_EMAIL
  delete process.env.REDIS_URL
})

afterAll(async () => {
  await db.user_reports.deleteMany({ where: { reporter_id: { in: users } } })
  await db.message_reports.deleteMany({ where: { reporter_id: { in: users } } })
  await db.event_reports.deleteMany({ where: { user_id: { in: users } } })
  await cleanup(users, events)
  await closeDb()
  await Promise.all([page, staff].map((l) => new Promise((resolve) => l.server.close(resolve))))
}, 60_000)

async function person(label: string): Promise<Person> {
  const id = await makeUser(label)
  users.push(id)
  await onboard(id)
  return { id, token: signAccessToken(id, `${id}@itest.invalid`) }
}

/** A sweep time just past now on the database's clock (rows are stamped by it), so a clock skew cannot move a row out of its window. */
async function pastNow(): Promise<Date> {
  const [{ now }] = await db.$queryRaw<{ now: Date }[]>`SELECT now() AS now`
  return new Date(now.getTime() + PAST_GRACE_MS)
}

const report = (as: Person, reportedId: string, reason: string) =>
  (userReport.POST as unknown as Handler)(
    new NextRequest("http://localhost/x", {
      method: "POST",
      headers: { authorization: `Bearer ${as.token}`, "content-type": "application/json" },
      body: JSON.stringify({ reason, description: DESCRIPTION }),
    }),
    { params: Promise.resolve({ userId: reportedId }) as Promise<never> }
  )

/** Runs one sweep at `now` and gives back only what the listeners got during it. */
async function sweep(now: Date): Promise<{ page: string[]; staff: string[] }> {
  page.bodies.length = 0
  staff.bodies.length = 0
  await runStaffAlertSweep(now)
  return { page: page.bodies.map((b) => JSON.parse(b).text), staff: staff.bodies.map((b) => JSON.parse(b).text) }
}

it("an under-18 report and a spam report, filed through the route: one page naming the urgent reason, one staff message, nothing about the people", async () => {
  const [reporter, first, second] = [await person("up_reporter"), await person("up_first"), await person("up_second")]
  // Everything already pending is announced here and out of the way: the next window holds this test's rows only.
  await sweep(await pastNow())
  await new Promise((resolve) => setTimeout(resolve, 1_500))

  expect((await report(reporter, first.id, "under_18")).status).toBe(201)
  expect((await report(reporter, second.id, "spam")).status).toBe(201)

  const got = await sweep(await pastNow())

  const rows = await db.$queryRaw<{ reason: string; created_at: Date }[]>`SELECT reason, created_at FROM user_reports ORDER BY created_at DESC LIMIT 2`
  console.log(`[readback] SELECT reason, created_at FROM user_reports ORDER BY created_at DESC LIMIT 2 -> ${rows.map((r) => `${r.reason} | ${r.created_at.toISOString()}`).join(" ; ")}`)
  console.log(`[readback] page listener got ${got.page.length}: ${JSON.stringify(got.page)}`)
  console.log(`[readback] staff listener got ${got.staff.length}: ${JSON.stringify(got.staff)}`)

  expect(rows.map((r) => r.reason).sort()).toEqual(["spam", "under_18"])
  expect(got.page).toHaveLength(1)
  expect(got.page[0]).toMatch(/^1 urgent report \(under 18 1\)\.\nhttps?:\/\/\S+\/dashboard\/moderation$/)
  expect(got.staff).toHaveLength(1)
  expect(got.staff[0]).toMatch(/^2 new reports; oldest pending \d+ (min|h|d)\.\nhttps?:\/\/\S+\/dashboard\/moderation$/)
  // Each body is `{ text }` and nothing else.
  for (const b of [...page.bodies, ...staff.bodies]) expect(Object.keys(JSON.parse(b))).toEqual(["text"])
  const everything = JSON.stringify([page.bodies, staff.bodies])
  expect(everything).not.toContain("Rahul")
  for (const p of [reporter, first, second]) {
    expect(everything).not.toContain(p.id)
    expect(everything).not.toContain("Test up_")
  }

  // A report already paged is never paged again.
  expect((await sweep(await pastNow())).page).toEqual([])
})

it("a threat report, filed through the route, pages at once", async () => {
  const [reporter, reported] = [await person("up_threat_reporter"), await person("up_threat_reported")]
  await sweep(await pastNow())
  await new Promise((resolve) => setTimeout(resolve, 1_500))

  expect((await report(reporter, reported.id, "threat")).status).toBe(201)
  const got = await sweep(await pastNow())

  expect(got.page).toHaveLength(1)
  expect(got.page[0]).toMatch(/^1 urgent report \(threat 1\)\.\nhttps?:\/\/\S+\/dashboard\/moderation$/)
  expect(got.staff[0]).toMatch(/^1 new report;/)
})

it("spam alone pages nobody (control)", async () => {
  const [reporter, reported] = [await person("up_spam_reporter"), await person("up_spam_reported")]
  await sweep(await pastNow())
  await new Promise((resolve) => setTimeout(resolve, 1_500))

  expect((await report(reporter, reported.id, "spam")).status).toBe(201)
  const got = await sweep(await pastNow())

  expect(got.page).toEqual([])
  expect(got.staff).toHaveLength(1)
  expect(got.staff[0]).toMatch(/^1 new report;/)
})

// Last in the file: it moves the sweep's mark to 2033, past every test above.
it("counts an urgent reason in all three report tables, read as the reasons list reads it (any case, padded), and only pending ones", async () => {
  const [reporter, reported] = [await person("up_kinds_reporter"), await person("up_kinds_reported")]
  const host = await person("up_kinds_host")
  const eventId = await makeEvent(host.id)
  events.push(eventId)
  const room = await db.chat_groups.create({ data: { event_id: eventId, name: "room", status: "active" } })
  // A window of its own, far from any other suite's rows: everything before it is announced first.
  const T = new Date("2033-03-03T03:03:00Z")
  await sweep(T)
  const rowAt = new Date(T.getTime() + 10_000)
  await db.user_reports.create({ data: { reporter_id: reporter.id, reported_id: reported.id, reason: " Impersonation ", created_at: rowAt } })
  await db.message_reports.create({ data: { reporter_id: reporter.id, message_id: room.id, message_type: "group", reason: "INTIMATE_IMAGE", created_at: rowAt } })
  await db.event_reports.create({ data: { event_id: eventId, user_id: reporter.id, reason: "child_safety", created_at: rowAt } })
  await db.event_reports.create({ data: { event_id: eventId, user_id: reporter.id, reason: "unsafe_venue", created_at: rowAt } })
  // Already decided: not paged.
  await db.user_reports.create({ data: { reporter_id: reporter.id, reported_id: reported.id, reason: "under_18", status: "resolved", created_at: rowAt } })

  const got = await sweep(new Date(T.getTime() + 60_000))

  expect(got.page).toHaveLength(1)
  expect(got.page[0]).toMatch(/^3 urgent reports \(child safety 1, impersonation 1, intimate image 1\)\.\n/)
  expect(got.staff[0]).toMatch(/^4 new reports;/)
})
