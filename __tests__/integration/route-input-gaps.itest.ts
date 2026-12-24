jest.mock("jose", () => ({ jwtVerify: jest.fn(), createRemoteJWKSet: jest.fn() }))
process.env.NEXTAUTH_SECRET ??= "itest-input-gaps-secret-of-32-characters"
process.env.MOBILE_JWT_SECRET ??= "itest-mobile-secret-0123456789abcdefghij"

import { NextRequest } from "next/server"
import { signAccessToken } from "@/lib/mobile-auth"
import { cleanup, closeDb, makeEvent, makeUser, onboard, testId } from "./helpers"

/* eslint-disable @typescript-eslint/no-require-imports */
const presenceRoute = require("@/app/api/mobile/events/[eventId]/presence/route") as typeof import("@/app/api/mobile/events/[eventId]/presence/route")
/* eslint-enable @typescript-eslint/no-require-imports */

/*
 * SCRUM-653: a presence ping whose body is the JSON `null` threw on
 * destructuring and answered 500.
 */
const users: string[] = []
const events: string[] = []
afterAll(async () => {
  await cleanup(users, events)
  await closeDb()
})

describe("a presence ping with a body that is not an object", () => {
  it.each([["null", "null"], ["a number", "7"], ["a string", '"hi"'], ["an array", "[1,2]"]])("answers 400 for %s", async (_label, raw) => {
    const id = await makeUser(testId("rig-p"))
    users.push(id)
    await onboard(id)
    const host = await makeUser(testId("rig-h"), "organizer")
    users.push(host)
    const eventId = await makeEvent(host)
    events.push(eventId)
    const res = await presenceRoute.POST(
      new NextRequest(`http://localhost/api/mobile/events/${eventId}/presence`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${signAccessToken(id, `${id}@itest.invalid`)}` },
        body: raw,
      }),
      { params: Promise.resolve({ eventId }) }
    )
    expect({ status: res.status, error: (await res.json()).error }).toEqual({ status: 400, error: "latitude and longitude are required" })
  })
})
