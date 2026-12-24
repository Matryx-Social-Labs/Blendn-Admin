/** `readAll`: together on the pool, one after the other on a transaction, the answers in the order asked either way. */
jest.mock("@/lib/db", () => ({ db: {} }))

import { db } from "@/lib/db"
import { readAll } from "@/lib/db-reads"

it.each([
  ["together on the pool", db, 2],
  ["one after the other on a transaction", {}, 1],
])("reads %s", async (_, client, atOnce) => {
  let running = 0
  let most = 0
  const read = <T>(answer: T) => async () => {
    most = Math.max(most, ++running)
    await new Promise((resolve) => setImmediate(resolve))
    running -= 1
    return answer
  }

  expect(await readAll(client, [read("first"), read(2)])).toEqual(["first", 2])
  expect(most).toBe(atOnce)
})
