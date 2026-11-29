import { NextRequest } from "next/server"

process.env.MOBILE_JWT_SECRET =
  process.env.MOBILE_JWT_SECRET ?? "itest-mobile-secret-0123456789abcdefghij"

import { signAccessToken } from "@/lib/mobile-auth"
import { DOORS_LEAD_MINUTES } from "@/lib/chat-window"
import { cleanup, closeDb, db, makeEvent, makeUser, occurrenceOf, onboard, putInRoom, testId } from "./helpers"

/* eslint-disable @typescript-eslint/no-require-imports */
const eventChat = require("@/app/api/mobile/events/[eventId]/chat/route") as typeof import("@/app/api/mobile/events/[eventId]/chat/route")
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * A room that has not opened yet tells the people it admits when it will, and
 * tells everybody else how to get in (D-064: a check-in at the event, or
 * running it; an RSVP or a saved event opens the Lobby only).
 *
 * Real Postgres because the claim is about rows NOT written: asking early must
 * leave no membership behind, and only a query can say so.
 */

const HOUR = 60 * 60 * 1000
const users: string[] = []
const events: string[] = []
const orgs: string[] = []
/** The refusal names its event (SCRUM-1560). */
const CHECK_IN_REQUIRED = (eventId: string) => ({
  success: false,
  error: "Check in at the venue to open the room.",
  errorCode: "FORBIDDEN",
  reasonCode: "CHECK_IN_REQUIRED",
  eventId,
})

afterAll(async () => {
  if (events.length) await db.event_favorites.deleteMany({ where: { event_id: { in: events } } })
  if (events.length) await db.presence_sessions.deleteMany({ where: { event_id: { in: events } } })
  await cleanup(users, events)
  await db.organisation_members.deleteMany({ where: { org_id: { in: orgs } } })
  await db.organisations.deleteMany({ where: { id: { in: orgs } } })
  await closeDb()
})

type Person = { id: string; token: string }

async function person(label: string): Promise<Person> {
  const id = await makeUser(testId(label))
  users.push(id)
  await onboard(id)
  return { id, token: signAccessToken(id, `${id}@itest.invalid`) }
}

/** An event starting in `hours`, run by an organisation whose owner is `host`. */
async function eventStartingIn(hours: number): Promise<{ eventId: string; start: Date; host: Person }> {
  const host = await person("opens-host")
  const org = await db.organisations.create({ data: { kind: "company", display_name: testId("opens-org"), status: "verified" } })
  orgs.push(org.id)
  await db.organisation_members.create({ data: { org_id: org.id, user_id: host.id, role: "owner" } })
  const eventId = await makeEvent(host.id)
  events.push(eventId)
  const start = new Date(Date.now() + hours * HOUR)
  await db.events.update({
    where: { id: eventId },
    data: { start_time: start, end_time: new Date(start.getTime() + 2 * HOUR), organizer_org_id: org.id },
  })
  await db.event_occurrences.updateMany({ where: { event_id: eventId }, data: { start_time: start, end_time: new Date(start.getTime() + 2 * HOUR) } })
  return { eventId, start, host }
}

async function ask(method: "GET" | "POST", eventId: string, as: Person) {
  const handler = eventChat[method] as unknown as (
    req: NextRequest,
    ctx: { params: Promise<{ eventId: string }> }
  ) => Promise<Response>
  const res = await handler(
    new NextRequest(`http://localhost/api/mobile/events/${eventId}/chat`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${as.token}` },
      ...(method === "POST" && { body: JSON.stringify({ content: "hello early" }) }),
    }),
    { params: Promise.resolve({ eventId }) }
  )
  return { status: res.status, json: await res.json() }
}

const memberRows = (eventId: string) =>
  db.chat_group_members.count({ where: { chat_group: { event_id: eventId } } })

describe("the room before its window", () => {
  let eventId: string
  let opensAt: string
  let host: Person
  let rsvp: Person
  let saver: Person
  let outsider: Person

  beforeAll(async () => {
    const e = await eventStartingIn(3 * 24)
    eventId = e.eventId
    host = e.host
    opensAt = new Date(e.start.getTime() - DOORS_LEAD_MINUTES * 60_000).toISOString()
    rsvp = await person("opens-rsvp")
    saver = await person("opens-saver")
    outsider = await person("opens-outsider")
    await db.event_rsvps.create({ data: { event_id: eventId, user_id: rsvp.id, status: "going" } })
    await db.event_favorites.create({ data: { event_id: eventId, user_id: saver.id } })
  })

  it("tells a host when it opens, and writes no membership", async () => {
    const res = await ask("GET", eventId, host)

    expect(res.status).toBe(403)
    expect(res.json).toMatchObject({
      success: false,
      errorCode: "CHAT_CLOSED",
      reasonCode: "NOT_OPEN_YET",
      opensAt,
    })
    expect(await memberRows(eventId)).toBe(0)
  })

  it("tells somebody who RSVP'd or saved it to check in, with no opensAt, and writes nothing", async () => {
    for (const p of [rsvp, saver]) {
      for (const method of ["GET", "POST"] as const) {
        expect(await ask(method, eventId, p)).toEqual({ status: 403, json: CHECK_IN_REQUIRED(eventId) })
      }
    }
    expect(await memberRows(eventId)).toBe(0)
  })

  it("names the room to the host once a row exists, and still writes no membership", async () => {
    const room = await db.chat_groups.findUniqueOrThrow({ where: { event_id: eventId }, select: { id: true } })

    const res = await ask("GET", eventId, host)

    expect(res.status).toBe(403)
    expect(res.json.chatGroupId).toBe(room.id)
    expect(res.json.reasonCode).toBe("NOT_OPEN_YET")
    expect(await memberRows(eventId)).toBe(0)
  })

  it("answers the host's send the same way, and a send does not join", async () => {
    const res = await ask("POST", eventId, host)

    expect(res.status).toBe(403)
    expect(res.json).toMatchObject({ errorCode: "CHAT_CLOSED", reasonCode: "NOT_OPEN_YET", opensAt })
    expect(await memberRows(eventId)).toBe(0)
  })

  it("gives somebody with no stake nothing about when: the check-in refusal, no opensAt", async () => {
    expect(await ask("GET", eventId, outsider)).toEqual({ status: 403, json: CHECK_IN_REQUIRED(eventId) })
    expect(await ask("POST", eventId, outsider)).toEqual({ status: 403, json: CHECK_IN_REQUIRED(eventId) })
    expect(await memberRows(eventId)).toBe(0)
  })
})

describe("no pre-event room (SCRUM-1026)", () => {
  it("is shut a day before to somebody who RSVP'd, where it used to open for them", async () => {
    const { eventId } = await eventStartingIn(12)
    const guest = await person("opens-a-day-out")
    await db.event_rsvps.create({ data: { event_id: eventId, user_id: guest.id, status: "going" } })

    // No room yet, and they may not make it: not found, as for anybody the room would not admit.
    expect((await ask("GET", eventId, guest)).status).toBe(404)
    expect(await db.chat_groups.count({ where: { event_id: eventId } })).toBe(0)
    expect(await memberRows(eventId)).toBe(0)
  })
})

describe("the room inside its window", () => {
  it("opens at doors for somebody who checked in, and not for somebody who only RSVP'd (D-064)", async () => {
    // An hour before the start: past doors (90 minutes before), so open.
    const { eventId } = await eventStartingIn(1)
    const going = await person("opens-inside-going")
    const here = await person("opens-inside-here")
    await db.event_rsvps.create({ data: { event_id: eventId, user_id: going.id, status: "going" } })
    await putInRoom({ eventId, occurrenceId: await occurrenceOf(eventId), userId: here.id })

    const res = await ask("GET", eventId, here)
    expect(res.status).toBe(200)
    expect(res.json.data.write.allowed).toBe(true)
    expect(res.json.opensAt).toBeUndefined()
    expect(await memberRows(eventId)).toBe(1)

    expect(await ask("GET", eventId, going)).toEqual({ status: 403, json: CHECK_IN_REQUIRED(eventId) })
    expect(await memberRows(eventId)).toBe(1)
  })
})
