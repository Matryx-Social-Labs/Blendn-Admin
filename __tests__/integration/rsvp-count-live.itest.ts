import { NextRequest } from "next/server"

/*
 * The going count reaches another phone (CLEAN-01, SCRUM-1236).
 *
 * `emitEventRsvpUpdate` was once on a deletion list as an event nobody hears,
 * while the app's event page moves its count on it (SCRUM-1095). The route's
 * call is checked in going-lifecycle.itest.ts with the emitter mocked, so an
 * emitter that sent nothing, or to another room, passed. Here nothing is
 * mocked: the app's own Socket.io server and handshake, one person on the
 * event page, another saying they are going through the route, the row after.
 */
jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))

import { createServer } from "http"
import type { AddressInfo } from "net"
import { io as connect, type Socket as ClientSocket } from "socket.io-client"
import { signAccessToken } from "@/lib/mobile-auth"
import { initSocketServer } from "@/lib/socket-server"
import { stopSponsoredScheduler } from "@/lib/sponsored-scheduler"
import { cleanup, closeDb, db, makeEvent, makeUser, onboard, testId } from "./helpers"

/* eslint-disable @typescript-eslint/no-require-imports */
const rsvpRoute = require("@/app/api/mobile/events/[eventId]/rsvp/route") as typeof import("@/app/api/mobile/events/[eventId]/rsvp/route")
/* eslint-enable @typescript-eslint/no-require-imports */

const users: string[] = []
const events: string[] = []
const httpServer = createServer()
const io = initSocketServer(httpServer)
let watching: ClientSocket | null = null

beforeAll(async () => {
  await new Promise<void>((resolve) => httpServer.listen(0, resolve))
})

afterAll(async () => {
  watching?.close()
  stopSponsoredScheduler()
  globalThis.__blendnSocketIo = null
  await new Promise<void>((resolve) => io.close(() => resolve()))
  await cleanup(users, events)
  await closeDb()
})

async function person(label: string) {
  const id = await makeUser(testId(label))
  users.push(id)
  await onboard(id)
  const { email } = await db.user.findUniqueOrThrow({ where: { id }, select: { email: true } })
  return { id, token: signAccessToken(id, email) }
}

async function until(done: () => boolean | Promise<boolean>, ms = 5000) {
  for (let waited = 0; waited < ms; waited += 25) {
    if (await done()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error("waited too long")
}

const rsvp = (method: "POST" | "DELETE", eventId: string, token: string) =>
  rsvpRoute[method](
    new NextRequest(`http://localhost/api/mobile/events/${eventId}/rsvp`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      ...(method === "POST" && { body: JSON.stringify({ status: "going" }) }),
    }),
    { params: Promise.resolve({ eventId }) }
  )

it("moves the count on another person's open event page when somebody says they are going, and again when they withdraw", async () => {
  const host = await makeUser(testId("rcl-host"), "organizer")
  users.push(host)
  const [eventId, elsewhere] = [await makeEvent(host), await makeEvent(host)]
  events.push(eventId, elsewhere)
  const [watcher, goer] = [await person("rcl-watcher"), await person("rcl-goer")]

  const { port } = httpServer.address() as AddressInfo
  const heard: unknown[] = []
  const socket = connect(`http://localhost:${port}`, { auth: { token: watcher.token }, transports: ["websocket"], reconnection: false })
  watching = socket
  socket.on("event:rsvpUpdate", (update) => heard.push(update))
  socket.on("connect", () => socket.emit("join:event", eventId))
  await until(async () => (await io.in(`event:${eventId}`).fetchSockets()).length === 1)

  // Another event's count is not this page's.
  expect((await rsvp("POST", elsewhere, goer.token)).status).toBe(200)
  expect((await rsvp("POST", eventId, goer.token)).status).toBe(200)
  await until(() => heard.length > 0)
  expect(heard).toEqual([{ eventId, rsvpCount: 1 }])
  const going = await db.event_rsvps.findMany({ where: { event_id: eventId }, select: { user_id: true, status: true } })
  expect(going).toEqual([{ user_id: goer.id, status: "going" }])

  expect((await rsvp("DELETE", eventId, goer.token)).status).toBe(200)
  await until(() => heard.length > 1)
  expect(heard[1]).toEqual({ eventId, rsvpCount: 0 })
  const left = await db.event_rsvps.count({ where: { event_id: eventId, status: "going" } })
  expect(left).toBe(0)

  console.log(`CLEAN-01 read back: event_rsvps going rows after the RSVP ${going.length}, after the withdrawal ${left}; event:rsvpUpdate heard ${heard.length}`)
})
