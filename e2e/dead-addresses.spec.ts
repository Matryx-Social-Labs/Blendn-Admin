import { test, expect } from "@playwright/test"

import { DEAD_ADDRESSES } from "./fixtures/dead-addresses"

/** Asked of the running server, because which file answers a path is the router's to say (SCRUM-663). */
const ID = "00000000-0000-4000-8000-000000000000"

test("every deleted address answers as one that is not there", async ({ request }) => {
  const answered: typeof DEAD_ADDRESSES = []
  for (const [method, path] of DEAD_ADDRESSES) {
    const res = await request.fetch(path.replace(/\[\w+\]/g, ID), { method })
    console.log(`[readback] ${method} ${path} -> ${res.status()}`)
    answered.push([method, path, res.status()])
  }
  expect(answered).toEqual(DEAD_ADDRESSES)
  // Control: the same request at an address that stays is refused for its missing token.
  expect((await request.get("/api/mobile/events")).status()).toBe(401)
})
